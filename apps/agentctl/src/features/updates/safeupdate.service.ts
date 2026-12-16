// Safe updates: what heavy work runs, the releases (last good, held) and the way back to the last good one, and the
// check of the host's units and the core services after a deploy. The lifecycle is machine.ts; what needs no machine
// is utils/safeupdate.ts.
import { readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';
import { replaceFile } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import type { Cluster } from '@/core/config.ts';
import { LOCK_HOLDER_ENV, Util, type Failed, type UtilApi } from '@/core/util.ts';
import { install } from '@/features/setup/index.ts';
import {
  StacksDeployService,
  StacksHealthService,
  StacksLayoutService,
  StacksRenderService,
} from '@/features/stacks/index.ts';
import type { Progress, UpdateState } from './machine.ts';
import {
  containerStarts,
  coreStacks,
  defaultReleases,
  downIn,
  GOOD,
  HEAVY_EVERY_S,
  HEAVY_WAIT_S,
  HELD,
  heavyPhrases,
  isUnit,
  memoryShort,
  ownUnit,
  POOL,
  rollbackFrom,
  SCAN_UNIT,
  settleWait,
  UNITS,
  unitStart,
} from './utils/safeupdate.ts';
import type { RunFailure } from './utils/types.ts';

export interface GuardOptions {
  scheduled: boolean;
  force: boolean;
}

// What the heavy-work check reads of the host: the units of the pool, memory pressure and size, and its own unit.
export interface Probe {
  poolUnits: Effect.Effect<string[]>;
  pressure: Effect.Effect<string>;
  meminfo: Effect.Effect<string>;
  self: Effect.Effect<string>;
}

// agentctl <command> as a release runs it: [exit code, output].
export interface RollbackRun {
  // agentctl <command> as the release `name` runs it, its own code on the host's Bun, under the lock this update holds
  command(name: string, command: string, configPath: string): Effect.Effect<[number, string], RunFailure>;
  apply(name: string, configPath: string): Effect.Effect<[number, string], RunFailure>;
  // the services back onto that release's code, where they run: seconds
  reload(name: string, configPath: string): Effect.Effect<[number, string], RunFailure>;
}

export interface UpdatesSafeupdate {
  readonly releasesDir: string; // the folder the launcher builds releases in
  // what heavy work runs now, one phrase each; none: an update may deploy
  heavyWork: Effect.Effect<string[]>;
  // a running storage scan is stopped as the deploy starts; its next run is the watcher's
  stopScan: Effect.Effect<void, RunFailure>;
  // before an update deploys: clear, or the machine moved to waiting and then on (clear or postponed), or refused
  guard(p: Progress, opts: GuardOptions): Effect.Effect<UpdateState, Failed | RunFailure>;
  // the release `current` points at, by name ('' when there is none)
  currentRelease: Effect.Effect<string>;
  goodRelease: Effect.Effect<string | null>;
  heldRelease: Effect.Effect<string>;
  // the current release came up healthy: it is the one a later rollback goes back to
  markGood: Effect.Effect<string>;
  // where a rollback goes: the last good release, else the one this update started from; null when neither is there or
  // it is the release that failed
  rollbackTarget(from?: string): Effect.Effect<string | null>;
  rollbackRun: RollbackRun;
  // `current` back to the last good release, the failed one held (the launcher won't rebuild it until HEAD moves on), the
  // services restarted onto its code at once (a release built for mounts; one from before has its code in its images,
  // which its apply puts back), and its apply, so the stacks and host units are its again; the release gone back to, or
  // why not
  rollBack(configPath: string): Effect.Effect<{ to: string; error: string }, RunFailure>;
  // when each unit and container (by id) last started, in seconds; those that can't be told are left out
  startedAt(units: string[], ids: string[]): Effect.Effect<number[], RunFailure>;
  // '' when the host units run and every service of the core and Docket stacks is up, each started at least SETTLE_S ago
  // (one this deploy restarted is waited for, the rest are long up); else what isn't
  servicesDown(cfg: Cluster, steady?: readonly string[]): Effect.Effect<string, RunFailure>;
}

export class UpdatesSafeupdateService extends Context.Service<UpdatesSafeupdateService, UpdatesSafeupdate>()(
  'agentlab/updates/UpdatesSafeupdateService',
) {
  static make(
    util: UtilApi,
    stacks: {
      deploy: Context.Service.Shape<typeof StacksDeployService>;
      health: Context.Service.Shape<typeof StacksHealthService>;
      layout: Context.Service.Shape<typeof StacksLayoutService>;
      render: Context.Service.Shape<typeof StacksRenderService>;
    },
    releasesDir: string = defaultReleases(),
    given?: Probe,
  ): UpdatesSafeupdate {
    const { deploy, health, layout, render } = stacks;
    const at = (name: string): string => join(releasesDir, name);
    const text = (path: string): Effect.Effect<string> => Effect.map(util.readText(path), (t) => t ?? '');

    const probe: Probe = given ?? {
      poolUnits: Effect.sync(() => {
        try {
          return readdirSync(POOL).filter(isUnit);
        } catch {
          return [];
        }
      }),
      pressure: text('/proc/pressure/memory'),
      meminfo: text('/proc/meminfo'),
      self: Effect.map(text('/proc/self/cgroup'), ownUnit),
    };

    const heavyWork = Effect.gen(function* working() {
      const self = yield* probe.self;
      const units = yield* probe.poolUnits;
      return heavyPhrases(units, self, memoryShort(yield* probe.pressure, yield* probe.meminfo));
    });

    const stopScan = Effect.gen(function* stopping() {
      if (!(yield* probe.poolUnits).includes(`${SCAN_UNIT}.service`)) return;
      yield* util.run(['systemctl', 'stop', SCAN_UNIT], { check: false });
      yield* util.say('  stopped the storage scan; it runs again on its schedule');
    });

    const guard = (p: Progress, opts: GuardOptions): Effect.Effect<UpdateState, Failed | RunFailure> =>
      Effect.gen(function* guarding() {
        let heavy = yield* heavyWork;
        if (opts.force && heavy.length) yield* util.say(`  --force: deploying although ${heavy.join('; ')}`);
        if (opts.force || !heavy.length) {
          yield* stopScan;
          return yield* p.send({ type: 'clear' }, opts.force ? 'forced' : '');
        }
        const why = heavy.join('; ');
        if (!opts.scheduled) return yield* p.send({ type: 'refuse' }, why);
        yield* p.send({ type: 'heavy' }, why);
        const deadline = (yield* util.now) + HEAVY_WAIT_S;
        for (;;) {
          yield* util.say(
            `  heavy work is running (${heavy.join('; ')}): the update waits, next look in ${HEAVY_EVERY_S / 60} min`,
          );
          if ((yield* util.now) >= deadline) return yield* p.send({ type: 'gaveUp' }, heavy.join('; '));
          yield* util.sleep(HEAVY_EVERY_S);
          heavy = yield* heavyWork;
          if (!heavy.length) {
            yield* stopScan;
            return yield* p.send({ type: 'clear' }, 'the heavy work ended');
          }
        }
      });

    const link = (name: string): Effect.Effect<string | null> =>
      Effect.sync(() => {
        try {
          return readlinkSync(at(name));
        } catch {
          return null;
        }
      });

    const currentRelease = Effect.sync(() => {
      try {
        return basename(realpathSync(at('current')));
      } catch {
        return '';
      }
    });

    const goodRelease = Effect.gen(function* finding() {
      const name = yield* link(GOOD);
      return name && (yield* util.exists(join(releasesDir, name, '.built'))) ? name : null;
    });

    const heldRelease = Effect.map(text(at(HELD)), (t) => t.trim());

    const relink = (name: string, target: string): Effect.Effect<void> =>
      Effect.sync(() => {
        const tmp = at(`${name}.new`);
        rmSync(tmp, { force: true });
        symlinkSync(target, tmp);
        replaceFile(tmp, at(name));
      });

    const markGood = Effect.gen(function* marking() {
      const name = yield* currentRelease;
      if (!name) return '';
      if ((yield* link(GOOD)) !== name) yield* relink(GOOD, name);
      const held = yield* heldRelease;
      if (held && held !== name) {
        yield* Effect.sync(() => {
          rmSync(at(HELD), { force: true });
        });
      }
      return name;
    });

    const rollbackTarget = (
      from: string | undefined = process.env['AGENTLAB_RELEASE_FROM'],
    ): Effect.Effect<string | null> =>
      Effect.gen(function* targeting() {
        const bad = yield* currentRelease;
        const good = yield* goodRelease;
        const built = good === null && from ? yield* util.exists(join(releasesDir, from, '.built')) : false;
        return rollbackFrom(bad, good, from, built);
      });

    const command = (name: string, what: string, configPath: string): Effect.Effect<[number, string], RunFailure> =>
      Effect.gen(function* running() {
        const holder = String((yield* util.lockPid()) || process.pid);
        return yield* util.run(
          [install.BUN, join(at(name), 'apps', 'agentctl', 'src', 'main.ts'), what, '--config', configPath],
          { check: false, capture: false, env: { ...process.env, [LOCK_HOLDER_ENV]: holder } },
        );
      });

    const rollbackRun: RollbackRun = {
      command,
      apply: (name, configPath) => command(name, 'apply', configPath),
      reload: (name, configPath) => command(name, 'reload', configPath),
    };

    const rollBack = (configPath: string): Effect.Effect<{ to: string; error: string }, RunFailure> =>
      Effect.gen(function* rollingBack() {
        const bad = yield* currentRelease;
        const to = yield* rollbackTarget();
        if (!to) return { to: '', error: 'no earlier healthy release to go back to' };
        yield* relink('current', to);
        yield* Effect.sync(() => {
          writeFileAtomic(at(HELD), `${bad}\n`);
        });
        yield* util.say(`  rolling back: release ${bad} -> ${to}, applying it`);
        const reloaded = (yield* layout.mounted(at(to))) ? (yield* rollbackRun.reload(to, configPath))[0] : 0;
        const [rc] = yield* rollbackRun.apply(to, configPath);
        const error = [
          reloaded ? `restarting onto ${to} failed (exit ${reloaded})` : '',
          rc ? `apply of ${to} failed (exit ${rc})` : '',
        ]
          .filter(Boolean)
          .join('; ');
        return { to, error };
      });

    const startedAt = (units: string[], ids: string[]): Effect.Effect<number[], RunFailure> =>
      Effect.gen(function* starting() {
        const out: number[] = [];
        for (const unit of units) {
          const [rc, started] = yield* util.run(
            ['systemctl', 'show', '-P', 'ActiveEnterTimestamp', '--timestamp=unix', unit],
            { check: false },
          );
          const s = unitStart(rc, started);
          if (s !== undefined) out.push(s);
        }
        if (ids.length) {
          const [rc, started] = yield* util.run(['docker', 'inspect', '-f', '{{.State.StartedAt}}', ...ids], {
            check: false,
          });
          out.push(...containerStarts(rc, started));
        }
        return out;
      });

    const servicesDown = (cfg: Cluster, steady: readonly string[] = []): Effect.Effect<string, RunFailure> =>
      Effect.gen(function* checking() {
        const stacks = coreStacks(yield* render.core(cfg), yield* render.docket(cfg));
        // a container an in-place restart brought up has stayed healthy through its own gate (reload.service.ts): no wait for it
        const ids: string[] = [];
        for (const [stack] of stacks)
          ids.push(...(yield* deploy.containers(cfg, stack)).filter((id) => !steady.includes(id)));
        const starts = yield* startedAt(UNITS, ids);
        const first = yield* util.now; // nothing to tell by: the whole wait, as before
        const wait = settleWait(starts, first, yield* util.now);
        if (wait > 0) yield* util.sleep(wait);
        const down: string[] = [];
        for (const unit of UNITS) {
          if ((yield* util.run(['systemctl', 'is-active', '-q', unit], { check: false }))[0] !== 0)
            down.push(`${unit} not active`);
        }
        for (const [stack, services] of stacks) {
          const running = (yield* deploy.containers(cfg, stack)).length > 0 || (yield* deploy.deployedThisRun(stack));
          if (!running) continue; // never deployed here
          const seen: [string, string, string][] = [];
          for (const s of services) seen.push([s, ...(yield* health.serviceState(cfg, stack, s))]);
          down.push(...downIn(stack, seen));
        }
        return down.join('; ');
      });

    return {
      releasesDir,
      heavyWork,
      stopScan,
      guard,
      currentRelease,
      goodRelease,
      heldRelease,
      markGood,
      rollbackTarget,
      rollbackRun,
      rollBack,
      startedAt,
      servicesDown,
    };
  }

  static layer: Layer.Layer<
    UpdatesSafeupdateService,
    never,
    Util | StacksDeployService | StacksHealthService | StacksLayoutService | StacksRenderService
  > = Layer.effect(
    UpdatesSafeupdateService,
    Effect.gen(function* made() {
      const util = yield* Util;
      const deploy = yield* StacksDeployService;
      const health = yield* StacksHealthService;
      const layout = yield* StacksLayoutService;
      const render = yield* StacksRenderService;
      return UpdatesSafeupdateService.of(UpdatesSafeupdateService.make(util, { deploy, health, layout, render }));
    }),
  );
}
