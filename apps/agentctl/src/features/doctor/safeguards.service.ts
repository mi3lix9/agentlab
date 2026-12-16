// The checks of what keeps the host healthy: apply's safeguards, zram, the trims, the change lock, hung kernel tasks.
import { Context, Effect, Layer } from 'effect';
import { shortName, shortVersion } from '@agentlab/platform/utils/text';
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import type { Cluster } from '@/core/config.ts';
import { Lock, type LockApi } from '@/core/lock.ts';
import { LOCK, sizeBytes, Util, type UtilApi } from '@/core/util.ts';
import { deps, DepsService, type Deps } from '@/features/deps/index.ts';
import { earlyoom, safeguards as guards, storagegc } from '@/features/safeguards/index.ts';
import type { Checks } from '@/features/stacks/index.ts';
import { DoctorProbeService, type DoctorProbe } from './probe.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { LOCK_HOURS } from './utils/constants.ts';
import {
  cacheTrimFact,
  containerIn,
  containerNames,
  fstrimFact,
  stuckLine,
  stuckThread,
  uptimeOf,
  zramFact,
  zramSwap,
} from './utils/safety.ts';

export interface DoctorSafeguards {
  // the host's safeguards apply owns (earlyoom, autoheal, the services' memory reservation, zram, on WSL the cache trim,
  // elsewhere the watchdog): each as observed on the host
  readonly safeguards: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // the zram swap the kernel has on, and what it holds
  readonly zram: (c: Checks) => Effect.Effect<void, Fails>;
  // the disk budget's safeguards: the journal's size cap, BuildKit's GC in daemon.json, and the daily trim
  readonly diskGuards: (cfg: Cluster, c: Checks) => Effect.Effect<void, Fails>;
  // when the daily trim last ran and how it went
  readonly fstrim: (c: Checks) => Effect.Effect<void, Fails>;
  // WSL: when the cache trim last ran and the last release in its log
  readonly cacheTrim: (c: Checks) => Effect.Effect<void, Fails>;
  // a change holding agentctl's lock for hours is likely stuck, and every other change waits behind it
  readonly lockCheck: (c: Checks, path?: string, hours?: number) => Effect.Effect<void>;
  // dependencies the upgrade job held back: a note, and a warning once one has been held for two weeks
  readonly dependencies: (cfg: Cluster, c: Checks, now?: number) => Effect.Effect<void>;
  // a task hung in the kernel can't be killed, and a normal reboot tends to hang waiting on it (#31)
  readonly stuck: (c: Checks, proc?: string) => Effect.Effect<void, Fails>;
}

export class DoctorSafeguardsService extends Context.Service<DoctorSafeguardsService, DoctorSafeguards>()(
  'agentlab/doctor/DoctorSafeguardsService',
) {
  static make(util: UtilApi, probe: DoctorProbe, lock: LockApi, upgrades: Deps): DoctorSafeguards {
    const zram = (c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* swapping() {
        const ours = yield* probe.active(`${guards.ZRAM}.service`);
        const swap = zramSwap(yield* probe.read('/proc/swaps'));
        const algo = swap ? yield* probe.read(`/sys/block/${swap.dev}/comp_algorithm`) : undefined;
        const mmStat = swap ? yield* probe.read(`/sys/block/${swap.dev}/mm_stat`) : undefined;
        c.add(...zramFact(guards.ZRAM, ours, swap, algo, mmStat));
      });

    const fstrim = (c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* trimming() {
        const timer = yield* probe.active(`${guards.FSTRIM}.timer`);
        const log = yield* probe.read(guards.files.fstrimLog);
        const uptimeS = uptimeOf(yield* probe.read('/proc/uptime'));
        c.add(...fstrimFact(guards.FSTRIM, timer, guards.files.fstrimLog, log, uptimeS, yield* util.now));
      });

    const cacheTrim = (c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* caching() {
        const unit = `${guards.CACHE_TRIM}.service`;
        const timer = yield* probe.active(`${guards.CACHE_TRIM}.timer`);
        const ranUs = Number((yield* probe.show(unit, 'ExecMainExitTimestampMonotonic')) || 0);
        const status = yield* probe.show(unit, 'ExecMainStatus');
        const uptimeS = uptimeOf(yield* probe.read('/proc/uptime'));
        const log = yield* probe.read(guards.files.trimLog);
        c.add(...cacheTrimFact(guards.CACHE_TRIM, timer, ranUs, status, uptimeS, guards.files.trimLog, log));
      });

    const diskGuards = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* guarding() {
        c.add(
          'journald',
          (yield* probe.read(guards.files.journald)) === guards.journald(),
          `the journal keeps at most ${guards.JOURNAL_MAX} (${guards.files.journald})`,
          'agentctl apply',
          'warning',
        );
        const keep = guards.keepStorage(storagegc.cacheCap(cfg));
        let current = false;
        const daemon = yield* probe.read(guards.files.dockerDaemon);
        try {
          current = guards.daemonJson(daemon, keep) === null;
        } catch {
          current = false;
        }
        c.add(
          'buildkit-gc',
          current,
          `BuildKit's GC keeps the build cache to ${keep} (${guards.files.dockerDaemon}; Docker reads it when it starts)`,
          'agentctl apply',
          'warning',
        );
        yield* fstrim(c);
      });

    const safeguards = (cfg: Cluster, c: Checks): Effect.Effect<void, Fails> =>
      Effect.gen(function* safeguarding() {
        c.add(
          'earlyoom',
          (yield* probe.active('earlyoom')) && (yield* probe.read(earlyoom.files.config)) === earlyoom.render(),
          "earlyoom runs with agentlab's settings (kills a runaway at 6% free memory)",
          'agentctl apply',
        );
        c.add(
          'autoheal',
          (yield* probe.active(`${guards.AUTOHEAL}.timer`)) &&
            (yield* probe.read(guards.files.script)) === guards.script(cfg),
          `${guards.AUTOHEAL}.timer restarts containers unhealthy for ${guards.FAILED_CHECKS} checks`,
          'agentctl apply',
        );
        const reserve = yield* probe.show('system.slice', 'MemoryLow');
        c.add(
          'services-reserve',
          reserve !== '' && reserve !== 'infinity' && Number(reserve) >= sizeBytes(guards.SYSTEM_RESERVE),
          `system.slice keeps ${guards.SYSTEM_RESERVE} of memory for the host's services (MemoryLow=${reserve || '?'})`,
          'agentctl apply',
          'warning',
        );
        yield* zram(c);
        yield* diskGuards(cfg, c);
        if (yield* probe.isWsl) {
          yield* cacheTrim(c);
          return; // the Windows freeze watchdog covers a WSL host
        }
        const watchdog = yield* probe.show('', 'RuntimeWatchdogUSec');
        c.add(
          'watchdog',
          watchdog !== '' && watchdog !== '0' && watchdog !== 'infinity',
          `systemd pets the watchdog (RuntimeWatchdogUSec=${watchdog || '?'}): a hung host reboots`,
          'agentctl apply',
          'warning',
        );
      });

    const lockCheck = (c: Checks, path: string = LOCK, hours: number = LOCK_HOURS): Effect.Effect<void> =>
      Effect.gen(function* locking() {
        const fd = yield* lock.openRead(path);
        if (fd === undefined) return;
        if (yield* lock.tryShared(fd).pipe(Effect.ensuring(lock.close(fd)))) return; // free
        const holder = yield* util.lockHolder(path);
        let mtime = yield* util.now;
        try {
          mtime = statSync(path).mtimeMs / 1000;
        } catch {
          // gone since: its age is unknown
        }
        const ageH = ((yield* util.now) - mtime) / 3600;
        c.add(
          'agentctl-lock',
          ageH < hours,
          `agentctl change running: ${holder || 'unknown holder'}`,
          'if that process is stuck, stop it; other changes (the nightly update too) wait behind it',
        );
      });

    const dependencies = (cfg: Cluster, c: Checks, now: number = Date.now()): Effect.Effect<void> =>
      Effect.gen(function* holding() {
        const d = yield* upgrades.read(cfg);
        if (!d.held.length) {
          c.add('dependencies', true, `dependencies: ${deps.line(d)}`);
          return;
        }
        for (const h of d.held) {
          const days = Math.floor((now - h.at) / 86_400_000);
          c.add(
            `dependency-${h.name}`,
            false,
            `${shortName(h.name)} ${shortVersion(h.version)} held back for ${days} days: it fails ${h.check}`,
            'see the deps-upgrade job (or, for a rollback, agentctl update) on the hub for the failing check; it is tried ' +
              'again with a newer version',
            days >= deps.HELD_WARN_DAYS ? 'warning' : 'info',
          );
        }
      });

    const read = (path: string): string | undefined => {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return undefined;
      }
    };

    const list = (path: string): string[] => {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    };

    // {pid: [name, why]} for threads in uninterruptible sleep while dying or dumping core: they never wake.
    const stuckTasks = (proc: string): Map<string, [string, string]> => {
      const out = new Map<string, [string, string]>();
      for (const pid of list(proc).filter((n) => /^\d+$/.test(n))) {
        let tids: string[];
        try {
          if (!lstatSync(`${proc}/${pid}`).isDirectory()) continue;
          tids = readdirSync(`${proc}/${pid}/task`);
        } catch {
          continue;
        }
        for (const tid of tids) {
          const stat = read(`${proc}/${pid}/task/${tid}/stat`);
          const wchan = read(`${proc}/${pid}/task/${tid}/wchan`)?.trim();
          if (stat === undefined || wchan === undefined) continue;
          const thread = stuckThread(stat, wchan);
          if (!thread) continue;
          if (thread[1] === 'dumping core' || !out.has(pid)) out.set(pid, thread);
        }
      }
      return out;
    };

    const stuck = (c: Checks, proc = '/proc'): Effect.Effect<void, Fails> =>
      Effect.gen(function* sticking() {
        let found = stuckTasks(proc);
        if (found.size) {
          yield* util.sleep(3); // a dying process may be flushing its files: count only what's still there
          const first = found;
          found = new Map([...stuckTasks(proc)].filter(([pid]) => first.has(pid)));
        }
        if (!found.size) return;
        const [, listed] = yield* util.run(['docker', 'ps', '-a', '--no-trunc', '--format', '{{.ID}} {{.Names}}'], {
          check: false,
        });
        const names = containerNames(listed);
        const tasks = [...found]
          .sort(([a], [b]) => Number(a) - Number(b))
          .map(([pid, [name, why]]) => stuckLine(pid, name, why, containerIn(read(`${proc}/${pid}/cgroup`)), names));
        c.add(
          'stuck-tasks',
          false,
          `stuck in the kernel, unkillable: ${tasks.join('; ')}`,
          'it goes only with a reboot, and a normal reboot will likely hang on it: plan a forced reset (power-cycle)',
          'warning',
        );
      });

    return { safeguards, zram, diskGuards, fstrim, cacheTrim, lockCheck, dependencies, stuck };
  }

  static layer: Layer.Layer<DoctorSafeguardsService, never, Util | DoctorProbeService | Lock | DepsService> =
    Layer.effect(
      DoctorSafeguardsService,
      Effect.gen(function* made() {
        return DoctorSafeguardsService.of(
          DoctorSafeguardsService.make(yield* Util, yield* DoctorProbeService, yield* Lock, yield* DepsService),
        );
      }),
    );
}
