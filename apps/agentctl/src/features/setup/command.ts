// `agentctl setup`: guided setup; re-runnable, stops only where a person must act.
import { hubUrls } from '@agentlab/platform/cluster';
import { Context, Effect, Layer, Result } from 'effect';
import { Config, parseToml, type Cluster, type ConfigApi } from '@/core/config.ts';
import { Failed, Needs } from '@/core/errors.ts';
import { OUT, Plan, Util, type UtilApi } from '@/core/util.ts';
import { ApplyCommand, type Apply } from '@/features/apply/command.ts';
import type { DoctorProbeService } from '@/features/doctor/index.ts';
import { NetworkSetupService, type NetworkSetup } from '@/features/network/index.ts';
import { limitedSudo } from '@/features/privileges/index.ts';
import type { SecretsService } from '@/features/secrets/index.ts';
import { SetupAskService, type SetupAsk } from './ask.service.ts';
import { SetupConfigService, type SetupConfig } from './config.service.ts';
import { SetupInitService, type SetupInit } from './init.service.ts';
import { SetupInstallService, type SetupInstall } from './install.service.ts';
import { SetupReadinessService, type SetupReadiness } from './readiness.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import {
  hasAnswers,
  type Asker,
  type Flags,
  type SetupOptions,
  type SetupResult,
  type SetupSteps,
  type Where,
} from './utils/setup.ts';
import { tomlText, summary } from './utils/toml.ts';

export interface SetupRun {
  // the guided setup: answers (flags, questions or defaults), cluster.toml, then init, install, Cloudflare and apply
  readonly setup: (configPath: string, flags: Flags, opts?: SetupOptions) => Effect.Effect<SetupResult, Fails>;
  // the line that says where the dashboard is
  readonly where: (cfg: Cluster) => Effect.Effect<Where>;
}

export class SetupCommand extends Context.Service<SetupCommand, SetupRun>()('agentlab/setup/SetupCommand') {
  static make(
    util: UtilApi,
    config: ConfigApi,
    ask: SetupAsk,
    settings: SetupConfig,
    init: SetupInit,
    install: SetupInstall,
    apply: Apply,
    network: NetworkSetup,
    readiness: SetupReadiness,
  ): SetupRun {
    // Run a step; when it needs a person, say what and, at a terminal, wait and retry.
    const untilDone = <A>(step: Effect.Effect<A, Fails>, asker: Asker, attempts = 10): Effect.Effect<A, Fails> =>
      Effect.gen(function* retrying() {
        for (let i = 0; i < attempts; i++) {
          const tried = yield* Effect.result(step);
          if (Result.isSuccess(tried)) return tried.success;
          if (!(tried.failure instanceof Needs && asker.interactive)) return yield* tried.failure;
          yield* util.say(`\n${tried.failure.message}`);
          yield* asker.ask('Press Enter when that is done (Ctrl-C to stop; `agentctl setup` picks up from here later)');
        }
        return yield* step;
      });

    const where = (cfg: Cluster): Effect.Effect<Where> =>
      Effect.gen(function* locating() {
        const { url: hub, full } = hubUrls(cfg);
        const also = full === hub ? '' : ` (or ${full})`;
        yield* util.say(`\nDone. Open your dashboard at ${hub}${also} and sign in to Claude or Codex there.`);
        return { hub };
      });

    const needsCloudflare = (cfg: Cluster): boolean =>
      cfg.auth.mode === 'cloudflare-access' || cfg.auth.ingress === 'cloudflared';

    return {
      where,
      setup: (configPath, flags, opts = {}) =>
        Effect.gen(function* setting() {
          const interactive = opts.interactive ?? (!OUT.json && Boolean(process.stdin.isTTY));
          const asker = ask.asker(flags, interactive, opts.ask ?? ask.readLine);
          const steps: SetupSteps = opts.steps ?? {
            check: (cfg) => readiness.check(cfg),
            init: () => init.init(configPath),
            install: (cfg) => install.install(cfg, configPath),
            cloudflare: (cfg) =>
              network
                .setup(cfg, new Plan(false, util), configPath)
                .pipe(Effect.catchTag('ApiError', (error) => Effect.die(error))),
            apply: (cfg) => apply.apply(cfg, configPath, false, null, false),
          };
          let keep = (yield* util.exists(configPath)) && !hasAnswers(flags);
          if (keep && interactive) keep = yield* asker.yes(`Keep the configuration in ${configPath}?`, true);
          if (keep) {
            yield* util.say(`using ${configPath}`);
          } else {
            // the answers (isolation, storage, deploy, hosts) are the caller's, and setup writes them as root's config
            if (yield* limitedSudo(util)) {
              return yield* new Failed(
                `setup would write ${configPath} from answers you give, which this sudo rule does not allow: write it ` +
                  `with \`sudoedit ${configPath}\` (cluster.example.toml shows the options), then run ` +
                  '`sudo agentctl setup` with no answers, which keeps it, or `sudo agentctl apply`',
              );
            }
            const a = yield* ask.answers(flags, asker, opts.facts ? opts.facts() : yield* settings.facts());
            if (asker.missing.length) {
              return yield* new Needs(`setup needs: ${asker.missing.join(', ')} (or run it at a terminal to be asked)`);
            }
            for (const line of summary(a)) yield* util.say(`  ${line}`);
            const text = tomlText(a);
            yield* config.resolve(yield* Effect.try({ try: () => parseToml(text), catch: (e) => e as Failed }));
            if (flags.config_only) {
              yield* settings.writeConfig(configPath, text, asker, flags.yes);
              return { config: configPath };
            }
            if (interactive && !(yield* asker.yes('Set it up like this?', true)))
              return yield* new Failed('stopped; nothing was changed');
            yield* settings.writeConfig(configPath, text, asker, flags.yes);
          }
          // everything the machine must be able to do, before anything is changed: every problem no step can fix, at once
          // (the config is written by now, so a fix and a rerun carry on from here)
          yield* untilDone(steps.check(yield* config.load(configPath)), asker);
          yield* steps.init();
          let cfg = yield* config.load(configPath);
          yield* settings.gatherSecrets(cfg, asker);
          const loaded = cfg;
          yield* untilDone(steps.install(loaded), asker);
          if (needsCloudflare(cfg)) {
            yield* untilDone(steps.cloudflare(loaded), asker);
            cfg = yield* config.load(configPath); // reload: setup wrote the team and the Access audience
          }
          yield* steps.apply(cfg);
          return { config: configPath, open: yield* where(cfg) };
        }),
    };
  }

  // The config service is provided here: it reads the doctor's probe, and the doctor imports setup (so the index cannot).
  static layer: Layer.Layer<
    SetupCommand,
    never,
    | Util
    | Config
    | SetupAskService
    | SetupInitService
    | SetupInstallService
    | ApplyCommand
    | NetworkSetupService
    | SetupReadinessService
    | DoctorProbeService
    | SecretsService
  > = Layer.effect(
    SetupCommand,
    Effect.gen(function* made() {
      return SetupCommand.of(
        SetupCommand.make(
          yield* Util,
          yield* Config,
          yield* SetupAskService,
          yield* SetupConfigService,
          yield* SetupInitService,
          yield* SetupInstallService,
          yield* ApplyCommand,
          yield* NetworkSetupService,
          yield* SetupReadinessService,
        ),
      );
    }),
  ).pipe(Layer.provide(SetupConfigService.layer));
}
