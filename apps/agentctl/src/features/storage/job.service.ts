// The background job of a conversion (`agentctl storage convert <disk>`, launched as a unit by convert.service.ts):
// copying -> waiting -> switching -> done, or paused with why; blocked without the tools it needs. The states and what
// each means are in utils/convert.ts.
import { gigabytes } from '@agentlab/core/size-rules';
import { replaceFile } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { rmdirSync } from 'node:fs';
import { dirname, relative } from 'node:path';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { Lock, type LockApi } from '@/core/lock.ts';
import { Failed, LOCK, Plan, Util, type UtilApi } from '@/core/util.ts';
import { IllegalStateError } from '@/core/utils/machine.ts';
import { NotAFolder } from '@/features/agents/index.ts';
import { StacksDeployService } from '@/features/stacks/index.ts';
import { StorageConvertService, type StorageConvert } from './convert.service.ts';
import { StorageDisksService, type StorageDisks } from './disks.service.ts';
import { StorageShrinkService, type StorageShrink } from './shrink.service.ts';
import { StorageStagedService, type Seen, type StorageStaged } from './staged.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import type { Deploy } from './utils/deploy.ts';
import {
  CATCH_UP_S,
  IDLE_POLL_S,
  PROGRESS_S,
  stageOf,
  TOOLS,
  unitName,
  WAIT_FOR_S,
  type Progress,
  type Stage,
} from './utils/convert.ts';
import { HEADROOM, NOCOW, reserveBytes, type Unit } from './utils/disks.ts';

type JobFails = Fails | IllegalStateError;

export interface StorageJob {
  // the background job: copying -> waiting -> switching -> done, or paused with why; blocked without TOOLS
  job(cfg: Cluster, disk: string): Effect.Effect<void, JobFails>;
}

export class StorageJobService extends Context.Service<StorageJobService, StorageJob>()(
  'agentlab/storage/StorageJobService',
) {
  static make(
    util: UtilApi,
    lock: LockApi,
    disks: StorageDisks,
    shrink: StorageShrink,
    staged: StorageStaged,
    convert: StorageConvert,
    deploy: Deploy,
  ): StorageJob {
    // the host's reserve in bytes, once it is sure a copy of the disk fits above it
    const room = (cfg: Cluster, u: Unit): Effect.Effect<number, Failed> =>
      Effect.gen(function* rooming() {
        const use = yield* disks.usage(u.mount);
        const hostUse = yield* disks.usage(dirname(u.image));
        const floor = hostUse ? reserveBytes(cfg, hostUse.size) : 0;
        if (!use || !hostUse || hostUse.avail - use.used * HEADROOM < floor) {
          const data = use ? `${gigabytes(use.used, 0)} GiB` : 'its data';
          return yield* new Failed(
            `the host needs room for a copy of ${data} and still its reserve (${gigabytes(floor, 0)} GiB)`,
          );
        }
        return floor;
      });

    // a new live pass's progress keeper: the bytes so far, the rate over the last stretch and the time left, saved every
    // PROGRESS_S (a small file write: the copy never waits on it)
    const meter = (cfg: Cluster, disk: string, p: Progress, fresh: boolean): Effect.Effect<Seen> =>
      Effect.gen(function* metering() {
        Object.assign(p, { passes: (p.passes ?? 0) + 1, fresh, copied: 0, rate: 0, eta: 0 });
        yield* convert.save(cfg, disk, p);
        let lastBytes = 0;
        let lastAt = 0;
        const seen: Seen = (copied, s) =>
          Effect.gen(function* seeing() {
            if (s - lastAt < PROGRESS_S) return;
            const now = (copied - lastBytes) / (s - lastAt);
            const rate = p.rate ? 0.5 * p.rate + 0.5 * now : now; // smoothed: rsync's flow is bursty
            const left = fresh ? p.data - copied : 0; // a catch-up pass copies only what changed: no telling the end
            Object.assign(p, {
              copied,
              rate: Math.round(rate),
              eta: left > 0 && rate > 0 ? Math.round(left / rate) : 0,
            });
            lastBytes = copied;
            lastAt = s;
            yield* convert.save(cfg, disk, p);
          });
        return seen;
      });

    // the disk's agents mid-turn
    const busyAgents = (cfg: Cluster, u: Unit): Effect.Effect<string[], Fails> =>
      Effect.gen(function* busy() {
        const ids: string[] = [];
        for (const a of cfg.agents) {
          if (u.stacks.includes(`agentlab-agent-${a.id}`) && (yield* deploy.agentBusy(cfg, a))) ids.push(a.id);
        }
        return ids;
      });

    // until every agent on the disk is idle; another live pass every CATCH_UP_S keeps the last changes small, and one
    // more right before the switch
    const waitIdle = (cfg: Cluster, u: Unit, s: Stage, p: Progress): Effect.Effect<void, JobFails> =>
      Effect.gen(function* waiting() {
        let waited = 0;
        let sincePass = 0;
        for (let busy = yield* busyAgents(cfg, u); busy.length; busy = yield* busyAgents(cfg, u)) {
          if (JSON.stringify(busy) !== JSON.stringify(p.busy)) {
            p.busy = busy; // the hub says who it waits for
            yield* convert.save(cfg, u.name, p);
          }
          if (waited > WAIT_FOR_S) return yield* new Failed('its agents were not idle once in a week');
          if (sincePass >= CATCH_UP_S) {
            yield* convert.move(cfg, u.name, p, 'copying', 'a catch-up pass while its agents work');
            yield* staged.copy(s, false, yield* room(cfg, u), yield* meter(cfg, u.name, p, false));
            yield* convert.move(cfg, u.name, p, 'waiting');
            sincePass = 0;
          }
          yield* util.sleep(IDLE_POLL_S);
          waited += IDLE_POLL_S;
          sincePass += IDLE_POLL_S;
        }
        yield* staged.copy(s, false, yield* room(cfg, u));
      });

    const swap = (cfg: Cluster, u: Unit, s: Stage, p: Progress): Effect.Effect<boolean, JobFails> =>
      Effect.gen(function* swapping() {
        yield* convert.move(cfg, u.name, p, 'switching');
        const { image: img, mount: mnt } = u;
        const quiet = new Plan(false, util);
        const running: string[] = [];
        for (const st of u.stacks) {
          if ((yield* deploy.stackContainers(cfg, st)).some((c) => c.state === 'running')) running.push(st);
        }
        let held: string[] = [];
        // a failure before the swap leaves the ext4 disk as it was, and the copy so far for the next attempt
        const switching = Effect.gen(function* stopping() {
          for (const st of running) yield* deploy.stop(cfg, st, quiet);
          yield* disks.waitStopped(cfg, running);
          held = yield* disks.holders(mnt);
          if (held.length) yield* util.run(['docker', 'stop', ...held]);
          yield* util.run(['systemctl', 'set-property', '--runtime', unitName(u.name), 'MemoryHigh=infinity'], {
            check: false,
          });
          yield* staged.copy(s, true, 0); // nothing writes now
          yield* util.run(['umount', s.mount]);
          yield* disks.unmount(mnt, img);
          yield* Effect.sync(() => {
            replaceFile(s.image, img);
          });
          yield* disks.fstabBtrfs(img);
        });
        const switched = yield* Effect.exit(switching);
        yield* shrink.bringBack(cfg, u, running, held, true, true, quiet);
        yield* Effect.sync(() => {
          try {
            rmdirSync(s.mount);
          } catch {
            // still mounted or gone
          }
        });
        yield* switched;
        const now = (yield* disks.usage(mnt))?.used ?? 0;
        yield* convert.move(
          cfg,
          u.name,
          p,
          'done',
          `${gigabytes(p.data, 0)} GiB on ext4, ${gigabytes(now, 0)} GiB on btrfs (compressed)`,
        );
        return true;
      });

    // with the disk's stacks stopped (seconds: only what changed since the last pass is left), the last copy, then the
    // btrfs image takes the ext4 one's place -> true; false, with nothing stopped, if a turn started meanwhile or
    // another agentctl change runs (the job holds agentctl's lock only for these seconds, never while it copies)
    const switchOver = (cfg: Cluster, u: Unit, s: Stage, p: Progress): Effect.Effect<boolean, JobFails> =>
      Effect.gen(function* switching() {
        if ((yield* busyAgents(cfg, u)).length) return false;
        const fd = yield* lock.openLock(LOCK);
        if (fd === undefined) return yield* swap(cfg, u, s, p); // no lock file to share (tests, not root)
        return yield* Effect.gen(function* locked() {
          if (!(yield* lock.tryExclusive(fd))) return false;
          yield* lock.record(fd, `${process.pid} storage convert (switching)\n`);
          return yield* swap(cfg, u, s, p);
        }).pipe(Effect.ensuring(lock.close(fd)));
      });

    // a step on one agent's files that met a link or a file where a folder belongs: warned, and the job goes on
    const flagged = (u: Unit, s: Stage, a: AgentCfg): Effect.Effect<void, Fails> =>
      Effect.gen(function* flagging() {
        for (const sub of NOCOW) {
          yield* disks.nocow(s.mount, `${relative(u.mount, a.path)}/${sub}`).pipe(
            Effect.catchIf(
              (error): error is NotAFolder => error instanceof NotAFolder,
              (error) => util.warn(error.message),
            ),
          );
        }
      });

    // the copy of the disk, up to the point it waits for its agents (state copying -> waiting)
    const firstCopy = (cfg: Cluster, u: Unit, s: Stage, p: Progress): Effect.Effect<void, JobFails> =>
      Effect.gen(function* copying() {
        const floor = yield* room(cfg, u); // before the new image takes any space
        p.data = (yield* disks.usage(u.mount))?.used ?? 0;
        const fresh = !(yield* util.exists(s.image)) || (yield* disks.fsType(s.image)) !== 'btrfs';
        yield* staged.ready(s);
        for (const a of cfg.agents) {
          // flagged before the copy writes them: the databases arrive without copy-on-write
          if (u.stacks.includes(`agentlab-agent-${a.id}`)) yield* flagged(u, s, a);
        }
        p.passes = 0;
        yield* staged.copy(s, false, floor, yield* meter(cfg, u.name, p, fresh));
        yield* convert.move(cfg, u.name, p, 'waiting', `${gigabytes(p.data, 0)} GiB copied`);
      });

    return {
      job: (cfg, disk) =>
        Effect.gen(function* running() {
          const u = (yield* disks.units(cfg)).find((x) => x.name === disk);
          if (!u) return yield* new Failed(`no disk ${disk}`);
          if ((yield* disks.fsType(u.image)) === 'btrfs') return;
          const found = yield* convert.progress(cfg, disk);
          const at = yield* util.now;
          const p: Progress =
            found === null || found.state === 'done' ? { state: 'paused', at, why: '', data: 0, started: at } : found;
          const s = stageOf(u);
          const absent: string[] = [];
          for (const [tool, pkg] of Object.entries(TOOLS)) if (!(yield* util.which(tool))) absent.push(pkg);
          const missing = [...new Set(absent)].sort();
          if (missing.length) {
            // checked before anything is made or copied
            yield* staged.discardUnmade(s);
            if (p.state === 'paused' || p.state === 'starting')
              yield* convert.move(cfg, disk, p, 'blocked', missing.join(', '));
            yield* util.warn(
              `${disk} disk: btrfs conversion waits for ${missing.join(', ')}: sudo agentctl update installs it`,
            );
            return;
          }
          yield* Effect.gen(function* converting() {
            if (['starting', 'paused', 'blocked'].includes(p.state)) yield* convert.move(cfg, disk, p, 'copying');
            if (p.state === 'copying') yield* firstCopy(cfg, u, s, p);
            yield* staged.ready(s); // mounted again if the job came back to a copy made before
            for (;;) {
              // a turn that starts just before the switch sends it back to waiting, nothing stopped
              yield* waitIdle(cfg, u, s, p);
              if (yield* switchOver(cfg, u, s, p)) return;
            }
          }).pipe(
            Effect.catchIf(
              (error): error is Failed | IllegalStateError =>
                error instanceof Failed || error instanceof IllegalStateError,
              (error) =>
                Effect.gen(function* pausing() {
                  if (p.state !== 'paused') yield* convert.move(cfg, disk, p, 'paused', error.message.slice(0, 300));
                  yield* util.warn(`${disk} disk: conversion paused: ${error.message}`);
                }),
            ),
          );
        }),
    };
  }

  static layer: Layer.Layer<
    StorageJobService,
    never,
    | Util
    | Lock
    | StorageDisksService
    | StorageShrinkService
    | StorageStagedService
    | StorageConvertService
    | StacksDeployService
  > = Layer.effect(
    StorageJobService,
    Effect.gen(function* made() {
      return StorageJobService.of(
        StorageJobService.make(
          yield* Util,
          yield* Lock,
          yield* StorageDisksService,
          yield* StorageShrinkService,
          yield* StorageStagedService,
          yield* StorageConvertService,
          yield* StacksDeployService,
        ),
      );
    }),
  );
}
