// The safeguards `apply` writes as systemd units and drop-ins: each one's files, replacing what an admin made by hand,
// then its unit enabled and running; a failure only warns.
import { Context, Effect, Layer } from 'effect';
import { rmSync } from 'node:fs';
import { ramBytes, type Cluster } from '@/core/config.ts';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { folder as hostAgentFolder } from '@/features/host-agent/index.ts';
import { StorageDisksService, type StorageDisks } from '@/features/storage/index.ts';
import { cacheCap } from './utils/storagegc.ts';
import {
  AUTOHEAL,
  CACHE_KEEP_MB,
  CACHE_TRIM,
  FAILED_CHECKS,
  files as hostFiles,
  FSTRIM,
  fstrimScript,
  fstrimService,
  fstrimTimer,
  JOURNAL_MAX,
  journald,
  keepStorage,
  maxUse,
  reserve,
  RUNTIME_WATCHDOG,
  script,
  service,
  sizeOnly,
  SOFTDOG,
  SYSTEM_RESERVE,
  timer,
  trimScript,
  trimService,
  trimTimer,
  watchdogConf,
  wslFreeKb,
  ZRAM,
  zramScript,
  zramService,
  zramSize,
  daemonJson,
} from './utils/safeguards.ts';

type Failure = Failed | TimeoutExpired;
type Write = readonly [path: string, text: string, mode: number, what: string];

// What it asks the machine
export interface UnitsHost {
  readonly active: (unit: string) => Effect.Effect<boolean, Failure>;
  readonly enabled: (unit: string) => Effect.Effect<boolean, Failure>;
  readonly ramBytes: Effect.Effect<number>;
  readonly hasWatchdog: Effect.Effect<boolean>;
}

export interface SafeguardsUnits {
  readonly host: UnitsHost;
  // the paths fstrim's script trims: the root, every mounted disk of agentlab's, the host agent's folder
  readonly trimPaths: (cfg: Cluster) => Effect.Effect<string[], Failure>;
  readonly ensureAutoheal: (cfg: Pick<Cluster, 'data'>, plan: Plan) => Effect.Effect<void, Failure>;
  readonly ensureZram: (plan: Plan, wsl: boolean) => Effect.Effect<void, Failure>;
  readonly ensureCacheTrim: (plan: Plan, wsl: boolean) => Effect.Effect<void, Failure>;
  readonly ensureReserve: (plan: Plan) => Effect.Effect<void, Failure>;
  readonly ensureWatchdog: (plan: Plan, wsl: boolean) => Effect.Effect<void, Failure>;
  readonly ensureJournald: (plan: Plan) => Effect.Effect<void, Failure>;
  // never restarts Docker (that would restart every container): the setting takes effect at Docker's next start
  readonly ensureBuildkitGc: (cfg: Cluster, plan: Plan) => Effect.Effect<void, Failure>;
  readonly ensureFstrim: (cfg: Cluster, plan: Plan) => Effect.Effect<void, Failure>;
  readonly ensure: (cfg: Cluster, plan: Plan, wsl: boolean) => Effect.Effect<void, Failure>;
}

export class SafeguardsUnitsService extends Context.Service<SafeguardsUnitsService, SafeguardsUnits>()(
  'agentlab/safeguards/SafeguardsUnitsService',
) {
  static host(util: UtilApi): UnitsHost {
    const state = (verb: string, unit: string, want: string): Effect.Effect<boolean, Failure> =>
      Effect.map(util.run(['systemctl', verb, unit], { check: false }), ([, out]) => out.trim() === want);
    return {
      active: (unit) => state('is-active', unit, 'active'),
      enabled: (unit) => state('is-enabled', unit, 'enabled'),
      ramBytes: Effect.sync(() => ramBytes()),
      hasWatchdog: util.exists(hostFiles.watchdogDevice),
    };
  }

  // `files`: where the units, scripts and drop-ins go (a test points them at its own)
  static make(
    util: UtilApi,
    host: UnitsHost,
    disks: StorageDisks,
    files: typeof hostFiles = hostFiles,
  ): SafeguardsUnits {
    const systemctl = (...args: string[]): Effect.Effect<void, Failure> =>
      Effect.gen(function* running() {
        const [rc, out] = yield* util.run(['systemctl', ...args], { check: false });
        if (rc)
          yield* util.warn(`systemctl ${args.join(' ')} failed (${out.trim().split('\n').at(-1) || `exit ${rc}`})`);
      });

    const remove = (path: string): Effect.Effect<void> =>
      Effect.sync(() => {
        rmSync(path, { force: true });
      });

    // A safeguard as systemd units: the hand-made one it replaces stopped, disabled and removed, its files written, and
    // its unit (a timer, or a boot-time service, run again when its files changed) enabled and running.
    const ensureUnits = (
      plan: Plan,
      unit: string,
      hand: { what: string; unit: string; paths: string[] },
      writes: readonly Write[],
    ): Effect.Effect<void, Failure> =>
      Effect.gen(function* ensuring() {
        const found: string[] = [];
        for (const path of hand.paths) if (yield* util.exists(path)) found.push(path);
        if (found.length) {
          yield* plan.change(
            `replace the hand-made ${hand.what} with ${unit.replace(/\.(timer|service)$/, '')}: stop and disable it, remove ${found.join(', ')}`,
            null,
            Effect.gen(function* replacing() {
              if (yield* util.exists(hand.paths[0] ?? '')) yield* systemctl('disable', '--now', hand.unit);
              for (const f of found) yield* remove(f);
            }),
          );
        }
        let changed = false;
        for (const [path, text, mode, what] of writes) {
          if ((yield* util.readText(path)) === text) continue;
          changed = true;
          yield* plan.change(`write ${path} (${what})`, null, util.writeIfChanged(path, text, mode));
        }
        if (changed || found.length) yield* plan.change('reload systemd', null, systemctl('daemon-reload'));
        if ((yield* host.enabled(unit)) && (yield* host.active(unit))) {
          if (changed && unit.endsWith('.service'))
            yield* plan.change(`run ${unit} again`, null, systemctl('restart', unit));
          return;
        }
        yield* plan.change(`enable and start ${unit}`, null, systemctl('enable', '--now', unit));
      });

    const ensureAutoheal = (cfg: Pick<Cluster, 'data'>, plan: Plan): Effect.Effect<void, Failure> =>
      ensureUnits(
        plan,
        `${AUTOHEAL}.timer`,
        {
          what: 'homelab-autoheal timer',
          unit: 'homelab-autoheal.timer',
          paths: [files.handTimer, files.handService, files.handScript],
        },
        [
          [files.script, script(cfg), 0o755, `restarts a container unhealthy for ${FAILED_CHECKS} checks, records it`],
          [files.service, service(), 0o644, 'runs the script, capped at 128M'],
          [files.timer, timer(), 0o644, 'every minute, from 3 minutes after boot'],
        ],
      );

    const ensureZram = (plan: Plan, wsl: boolean): Effect.Effect<void, Failure> =>
      Effect.gen(function* zramming() {
        const ram = yield* host.ramBytes;
        const size = zramSize(ram);
        yield* ensureUnits(
          plan,
          `${ZRAM}.service`,
          {
            what: 'homelab-zram swap',
            unit: 'homelab-zram.service',
            paths: [files.handZramService, files.handZramScript],
          },
          [
            [
              files.zramScript,
              zramScript(ram, wsl),
              0o755,
              `a zram swap of ${size} unless one is on, swappiness 100${wsl ? `, ${wslFreeKb(ram) >> 10} MB kept free` : ''}`,
            ],
            [files.zramService, zramService(), 0o644, 'runs the script at boot, capped at 128M'],
          ],
        );
      });

    const ensureCacheTrim = (plan: Plan, wsl: boolean): Effect.Effect<void, Failure> =>
      wsl
        ? ensureUnits(
            plan,
            `${CACHE_TRIM}.timer`,
            {
              what: 'homelab-cache-trim timer',
              unit: 'homelab-cache-trim.timer',
              paths: [files.handTrimTimer, files.handTrimService, files.handTrimScript],
            },
            [
              [
                files.trimScript,
                trimScript(),
                0o755,
                `gives back file cache above ${CACHE_KEEP_MB} MB, logs what it released`,
              ],
              [files.trimService, trimService(), 0o644, 'runs the script, capped at 128M'],
              [files.trimTimer, trimTimer(), 0o644, 'every 15 minutes, from 10 minutes after boot'],
            ],
          )
        : Effect.void;

    const ensureReserve = (plan: Plan): Effect.Effect<void, Failure> =>
      Effect.gen(function* reserving() {
        const hand = yield* util.exists(files.handReserve);
        const want = reserve();
        const changed = (yield* util.readText(files.reserve)) !== want;
        if (!hand && !changed) return;
        if (hand) {
          // it outranks /etc/systemd/system, so ours would never apply while it is there
          yield* plan.change(
            `remove ${files.handReserve} (set by hand; agentlab's own drop-in replaces it)`,
            null,
            remove(files.handReserve),
          );
        }
        if (changed) {
          yield* plan.change(
            `write ${files.reserve} (system.slice keeps ${SYSTEM_RESERVE} of memory)`,
            null,
            util.writeIfChanged(files.reserve, want),
          );
        }
        yield* plan.change(
          `reload systemd and apply MemoryLow=${SYSTEM_RESERVE} to system.slice now`,
          null,
          Effect.gen(function* applying() {
            yield* systemctl('daemon-reload');
            yield* systemctl('set-property', '--runtime', 'system.slice', `MemoryLow=${SYSTEM_RESERVE}`);
          }),
        );
      });

    const ensureWatchdog = (plan: Plan, wsl: boolean): Effect.Effect<void, Failure> =>
      Effect.gen(function* watching() {
        if (wsl) return;
        if (!(yield* host.hasWatchdog) && (yield* util.readText(files.softdog)) !== SOFTDOG) {
          yield* plan.change(
            'load softdog (no hardware watchdog here), now and at every boot',
            null,
            Effect.gen(function* loading() {
              yield* util.writeIfChanged(files.softdog, SOFTDOG);
              const [rc, out] = yield* util.run(['modprobe', 'softdog'], { check: false });
              if (rc) {
                const why = out.trim().split('\n').at(-1) || `exit ${rc}`;
                yield* util.warn(`softdog not loaded (${why}): the host has no watchdog`);
              }
            }),
          );
        }
        if ((yield* util.readText(files.watchdog)) === watchdogConf()) return;
        yield* plan.change(
          `write ${files.watchdog} (RuntimeWatchdogSec=${RUNTIME_WATCHDOG}: a hung host reboots) and re-execute systemd`,
          null,
          Effect.gen(function* writing() {
            yield* util.writeIfChanged(files.watchdog, watchdogConf());
            yield* systemctl('daemon-reexec');
          }),
        );
      });

    const ensureJournald = (plan: Plan): Effect.Effect<void, Failure> =>
      Effect.gen(function* journaling() {
        const hand = yield* util.readText(files.handJournald);
        const replace = hand !== undefined && sizeOnly(hand);
        if (hand !== undefined && !replace && maxUse(hand)) {
          yield* util.warn(
            `${files.handJournald} sets the journal's size too and outranks agentlab's ${files.journald}`,
          );
        }
        const want = journald();
        const ours = yield* util.readText(files.journald);
        const before = maxUse(ours) || (replace ? maxUse(hand) : '');
        if (replace) {
          yield* plan.change(
            `remove ${files.handJournald} (set by hand; agentlab's own drop-in replaces it)`,
            null,
            remove(files.handJournald),
          );
        }
        if (ours === want) return;
        yield* plan.change(
          `write ${files.journald} (the journal keeps at most ${JOURNAL_MAX})`,
          null,
          util.writeIfChanged(files.journald, want),
        );
        if (before === JOURNAL_MAX) return; // the limit it had already: no restart needed
        yield* plan.change(
          `restart systemd-journald (it keeps at most ${JOURNAL_MAX} now)`,
          null,
          systemctl('restart', 'systemd-journald'),
        );
      });

    const ensureBuildkitGc = (cfg: Cluster, plan: Plan): Effect.Effect<void, Failure> =>
      Effect.gen(function* buildkit() {
        const keep = keepStorage(cacheCap(cfg));
        const daemon = yield* util.readText(files.dockerDaemon);
        // undefined: the file is not JSON
        const next = yield* Effect.sync((): string | null | undefined => {
          try {
            return daemonJson(daemon, keep);
          } catch {
            return undefined;
          }
        });
        if (next === undefined) {
          yield* util.warn(
            `${files.dockerDaemon} is not valid JSON: BuildKit's GC is not set (agentctl still prunes after each build)`,
          );
          return;
        }
        if (next === null) return;
        yield* plan.change(
          `set BuildKit's GC in ${files.dockerDaemon} (build cache kept to ${keep}; from Docker's next start, agentctl ` +
            'prunes to it after each build meanwhile)',
          null,
          util.writeIfChanged(files.dockerDaemon, next),
        );
      });

    const trimPaths = (cfg: Cluster): Effect.Effect<string[], Failure> =>
      Effect.gen(function* listing() {
        const hostAgent = cfg.host_agent.enabled ? [hostAgentFolder(cfg)] : [];
        const mounts = (yield* disks.units(cfg)).map((u) => u.mount);
        return [...new Set(['/', ...mounts, ...hostAgent])];
      });

    const ensureFstrim = (cfg: Cluster, plan: Plan): Effect.Effect<void, Failure> =>
      Effect.gen(function* trimming() {
        const paths = yield* trimPaths(cfg);
        yield* ensureUnits(plan, `${FSTRIM}.timer`, { what: '', unit: '', paths: [] }, [
          [files.fstrimScript, fstrimScript(paths), 0o755, `trims ${paths.join(', ')} and logs what each gave back`],
          [files.fstrimService, fstrimService(), 0o644, 'runs the script in agentlab.slice, capped at 128M, idle I/O'],
          [files.fstrimTimer, fstrimTimer(), 0o644, 'every day, from 30 minutes after boot'],
        ]);
      });

    const ensure = (cfg: Cluster, plan: Plan, wsl: boolean): Effect.Effect<void, Failure> =>
      Effect.gen(function* ensuring() {
        yield* ensureAutoheal(cfg, plan);
        yield* ensureReserve(plan);
        yield* ensureWatchdog(plan, wsl);
        yield* ensureZram(plan, wsl);
        yield* ensureCacheTrim(plan, wsl);
        yield* ensureJournald(plan);
        yield* ensureBuildkitGc(cfg, plan);
        yield* ensureFstrim(cfg, plan);
      });

    return {
      host,
      trimPaths,
      ensureAutoheal,
      ensureZram,
      ensureCacheTrim,
      ensureReserve,
      ensureWatchdog,
      ensureJournald,
      ensureBuildkitGc,
      ensureFstrim,
      ensure,
    };
  }

  static layer: Layer.Layer<SafeguardsUnitsService, never, Util | StorageDisksService> = Layer.effect(
    SafeguardsUnitsService,
    Effect.gen(function* made() {
      const util = yield* Util;
      return SafeguardsUnitsService.of(
        SafeguardsUnitsService.make(util, SafeguardsUnitsService.host(util), yield* StorageDisksService),
      );
    }),
  );
}
