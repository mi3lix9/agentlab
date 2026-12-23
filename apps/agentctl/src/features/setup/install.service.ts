// `agentctl install`: one-time host setup via the host/install/ steps, then the images.
import { Context, Effect, Layer } from 'effect';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { Failed, Needs } from '@/core/errors.ts';
import { OUT, Plan, REPO, Util, type UtilApi } from '@/core/util.ts';
import { Verified, type VerifiedApi } from '@/core/verified.ts';
import { NetworkSetupService, type NetworkSetup } from '@/features/network/index.ts';
import { StacksImagesService, type StacksImages } from '@/features/stacks/index.ts';
import { SetupPreflightService, type SetupPreflight } from './preflight.service.ts';
import { SetupReadinessService, type SetupReadiness } from './readiness.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import {
  ENABLED,
  isStepFile,
  isUnitFile,
  SLICE,
  stepEnv,
  stepName,
  stepVars,
  TARGET,
  UNIT_STEPS,
  UNITS_VERIFIED,
  unitsAllRunning,
  type InstallTarget,
} from './utils/install.ts';

export interface SetupInstall {
  // what the unit steps read and what they left: their scripts and variables, the unit templates, the Valkey pin, and
  // the units, agentlab-disks and Valkey version they installed. The same twice, with the units enabled and active,
  // means they would write nothing
  unitsKey(cfg: Cluster, configPath: string): Effect.Effect<string>;
  // re-render the host's systemd units on an installed host, e.g. the slice's cap after total_memory changes; the host's
  // Valkey first, since a new release may name a new version and the queue unit runs it. Left out while what the steps
  // read and left is what a clean run saw (for a day at most) and every unit runs
  units(cfg: Cluster, configPath: string, plan: Plan): Effect.Effect<void, Fails>;
  // preflight.BASE packages added after this host's install (btrfs-progs), installed by apply and update with
  // host/install/lib.sh's apt_install; a failure is a warning with its fix, the other steps go on
  basePackages(plan: Plan): Effect.Effect<void, Fails>;
  aptInstall(packages: string[]): Effect.Effect<void, Fails>;
  // create the tunnel token before the cloudflared step when the API token is saved
  tunnelFirst(cfg: Cluster, env: Record<string, string | undefined>, configPath: string): Effect.Effect<void, Fails>;
  steps(): Effect.Effect<string[]>;
  install(
    cfg: Cluster,
    configPath: string,
    only?: string[] | null,
    skipImages?: boolean,
  ): Effect.Effect<{ steps: string[] }, Fails>;
}

export class SetupInstallService extends Context.Service<SetupInstallService, SetupInstall>()(
  'agentlab/setup/SetupInstallService',
) {
  static make(
    util: UtilApi,
    verified: VerifiedApi,
    preflight: SetupPreflight,
    images: StacksImages,
    network: NetworkSetup,
    readiness: SetupReadiness,
    target: InstallTarget = TARGET,
  ): SetupInstall {
    const unitsKey = (cfg: Cluster, configPath: string): Effect.Effect<string> =>
      Effect.gen(function* keying() {
        const unitFiles = (yield* util.exists(target.units))
          ? (yield* Effect.sync(() => readdirSync(target.units))).filter((n) => isUnitFile(n)).toSorted()
          : [];
        const readAll = (folder: string): Effect.Effect<string[]> =>
          Effect.gen(function* reading() {
            if (!(yield* util.exists(folder))) return [];
            const names = (yield* Effect.sync(() => readdirSync(folder))).toSorted();
            const texts: string[] = [];
            for (const n of names) texts.push((yield* util.readText(join(folder, n))) ?? '');
            return texts;
          });
        const steps: (string | undefined)[] = [];
        for (const n of [...UNIT_STEPS, 'lib.sh']) steps.push(yield* util.readText(join(REPO, 'host', 'install', n)));
        const written: [string, string | undefined][] = [];
        for (const n of unitFiles) written.push([n, yield* util.readText(join(target.units, n))]);
        return yield* verified.keyOf(
          'units',
          stepVars(cfg, configPath),
          steps,
          yield* readAll(join(REPO, 'host', 'systemd')),
          yield* util.readText(join(REPO, 'host', 'bin', 'agentlab-disks')),
          yield* util.readText(join(REPO, 'image', 'build-args')),
          yield* util.readText(join(REPO, 'versions.json')),
          written,
          yield* util.readText(target.disks),
          yield* util.readText(join(target.valkey, 'VERSION')),
          yield* util.exists(join(target.valkey, 'valkey-server')),
        );
      });

    // whether the slice and the units the steps start are all running and enabled: two questions to systemd
    const unitsRunning = (): Effect.Effect<boolean, Fails> =>
      Effect.gen(function* asking() {
        const lines = (cmd: string[]): Effect.Effect<string[], Fails> =>
          Effect.map(util.run(cmd, { check: false }), ([, out]) => out.split('\n').filter(Boolean));
        const active = yield* lines(['systemctl', 'is-active', SLICE, ...ENABLED]);
        const enabled = yield* lines(['systemctl', 'is-enabled', ...ENABLED]);
        return unitsAllRunning(active, enabled);
      });

    const units = (cfg: Cluster, configPath: string, plan: Plan): Effect.Effect<void, Fails> =>
      Effect.gen(function* rendering() {
        if (!(yield* util.exists(`${target.units}/${SLICE}`))) return;
        if (
          !plan.dry &&
          (yield* verified.fresh(cfg, UNITS_VERIFIED, yield* unitsKey(cfg, configPath))) &&
          (yield* unitsRunning())
        )
          return;
        if (plan.dry) {
          const [, out] = yield* util.run(['bash', join(REPO, 'host', 'install', '70-units.sh')], {
            check: false,
            env: { ...stepEnv(cfg, configPath), AGENTLAB_DRY: '1' },
          });
          for (const line of out.split('\n'))
            if (line.startsWith('would') || line.startsWith('    ')) yield* util.say(`  ${line}`);
          return;
        }
        for (const [step, only] of [
          ['15-valkey.sh', 'valkey'],
          ['70-units.sh', 'units'],
        ] as const) {
          const [rc, out] = yield* util.run(['bash', join(REPO, 'host', 'install', step)], {
            check: false,
            env: stepEnv(cfg, configPath),
          });
          for (const line of out.split('\n')) if (line.startsWith('changed')) yield* util.say(`  ${line}`);
          if (rc) {
            const why = out.trim().split('\n').at(-1);
            yield* util.warn(`host ${only} not updated (${why || `exit ${rc}`}): run agentctl install --only ${only}`);
            return;
          }
        }
        yield* verified.record(cfg, UNITS_VERIFIED, yield* unitsKey(cfg, configPath));
      });

    const aptInstall = (packages: string[]): Effect.Effect<void, Fails> =>
      Effect.gen(function* installing() {
        const lib = join(REPO, 'host', 'install', 'lib.sh');
        const [rc, out] = yield* util.run(['bash', '-c', 'source "$0" && apt_install "$@"', lib, ...packages], {
          check: false,
        });
        if (rc) {
          const why = out.trim().split('\n').at(-1) || `exit ${rc}`;
          yield* util.warn(`host packages not installed (${why}): run sudo apt-get install -y ${packages.join(' ')}`);
        }
      });

    const steps = (): Effect.Effect<string[]> =>
      Effect.gen(function* listing() {
        const folder = join(REPO, 'host', 'install');
        if (!(yield* util.exists(folder))) return [];
        return (yield* Effect.sync(() => readdirSync(folder)))
          .filter((n) => isStepFile(n))
          .sort()
          .map((n) => join(folder, n));
      });

    const tunnelFirst = (
      cfg: Cluster,
      env: Record<string, string | undefined>,
      configPath: string,
    ): Effect.Effect<void, Fails> =>
      Effect.gen(function* tunneling() {
        if (cfg.auth.ingress !== 'cloudflared' || (yield* util.exists(env['AGENTLAB_TUNNEL_TOKEN'] ?? ''))) return;
        if (!(yield* util.exists(cfg.cloudflare.api_token_file))) return;
        yield* util.say('  creating the Cloudflare tunnel first (agentctl cloudflare setup)');
        yield* network
          .setup(cfg, new Plan(false, util), configPath)
          .pipe(Effect.catchTag('ApiError', (error) => Effect.die(error)));
      });

    return {
      unitsKey,
      units,
      basePackages: (plan) =>
        Effect.gen(function* packaging() {
          const missing = yield* preflight.missingBase();
          if (missing.length) {
            yield* plan.change(`install missing host packages: ${missing.join(', ')}`, null, aptInstall(missing));
          }
        }),
      aptInstall,
      tunnelFirst,
      steps,
      install: (cfg, configPath, only = null, skipImages = false) =>
        Effect.gen(function* installing() {
          yield* util.needRoot('agentctl install');
          const blocked = yield* preflight.problems(cfg, true);
          if (blocked.length) {
            return yield* new Needs(blocked.map(([, message, fix]) => `${message} (fix: ${fix})`).join('; '));
          }
          const env = stepEnv(cfg, configPath);
          const manual: string[] = [];
          const files = yield* steps();
          let settled = false;
          for (const path of files) {
            const name = stepName(path);
            if (only?.length && !only.includes(name)) continue;
            // once Docker is there and before the first step that runs a container: its DNS and its state
            if (!settled && name !== 'docker') {
              settled = true;
              yield* readiness.settle(cfg);
            }
            yield* util.say(`== ${name}`);
            if (name === 'cloudflared') yield* tunnelFirst(cfg, env, configPath);
            const [rc, out] = yield* util.run(['bash', path], { check: false, capture: OUT.json, env });
            for (const line of out ? out.split('\n') : []) yield* util.say(`  ${line}`);
            if (rc === 2) manual.push(name);
            else if (rc) return yield* new Failed(`install step ${name} failed (exit ${rc})`);
          }
          if (!skipImages && !only?.length) {
            yield* util.say('== images');
            yield* images.ensure(cfg, new Plan(false, util));
          }
          if (manual.length) {
            return yield* new Needs(
              `steps that need you (${manual.join(', ')}): see above, then run agentctl setup again`,
            );
          }
          return { steps: (yield* steps()).map(stepName) };
        }),
    };
  }

  static layer: Layer.Layer<
    SetupInstallService,
    never,
    Util | Verified | SetupPreflightService | StacksImagesService | NetworkSetupService | SetupReadinessService
  > = Layer.effect(
    SetupInstallService,
    Effect.gen(function* made() {
      return SetupInstallService.of(
        SetupInstallService.make(
          yield* Util,
          yield* Verified,
          yield* SetupPreflightService,
          yield* StacksImagesService,
          yield* NetworkSetupService,
          yield* SetupReadinessService,
        ),
      );
    }),
  );
}
