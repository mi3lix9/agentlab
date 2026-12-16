// Shrinking a disk toward the size the config asks for, never below its data plus HEADROOM: live on btrfs, offline (its
// stacks stopped for the minute it takes, an undo file kept) on ext4.
import { GIB } from '@agentlab/core/size-rules';
import { Context, Effect, Layer } from 'effect';
import { unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { Failed, Plan, Util, type UtilApi } from '@/core/util.ts';
import { StacksDeployService } from '@/features/stacks/index.ts';
import { StorageDisksService, type StorageDisks } from './disks.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import type { Deploy } from './utils/deploy.ts';
import { gib0, HEADROOM, superblockBytes, undoFile, type Unit } from './utils/disks.ts';

export interface StorageShrink {
  // shrink toward `want`, never below the data plus HEADROOM; skips while one of its agents is mid-turn or the host
  // lacks room for the blocks the shrink moves (once inside the image, once in the undo file)
  shrink(cfg: Cluster, u: Unit, have: number, want: number, plan: Plan): Effect.Effect<void, Fails>;
  // a btrfs disk shrunk while mounted and in use: btrfs moves the data out of the cut-off end (refusing, with nothing
  // changed, when it won't fit), then the image is cut to match
  shrinkLive(u: Unit, want: number): Effect.Effect<void, Fails>;
  // stop whatever uses the disk, then shrink its filesystem offline with an undo file, check it, and only then cut the
  // image. Any failure rolls the filesystem back; the disk is always remounted (unless a roll back failed, when nothing
  // touches it again until a person looks) and its stacks restarted
  shrinkOffline(cfg: Cluster, u: Unit, want: number): Effect.Effect<void, Fails>;
  // undo the stops, each step on its own so one failure skips none of the others: the containers that only held the
  // disk (the hub) always restart; the person's stacks only on their mounted disk, and not after a failed roll back
  bringBack(
    cfg: Cluster,
    u: Unit,
    running: string[],
    held: string[],
    intact: boolean,
    wasMounted: boolean,
    quiet: Plan,
  ): Effect.Effect<void, Fails>;
  // after a shrink stopped partway: a filesystem that still checks clean is kept as it is; otherwise its undo file puts
  // it back as it was before the shrink
  rollBack(img: string): Effect.Effect<void, Fails>;
  // size of the ext4 filesystem in the image, from its superblock
  fsBytes(img: string): Effect.Effect<number, Fails>;
}

export class StorageShrinkService extends Context.Service<StorageShrinkService, StorageShrink>()(
  'agentlab/storage/StorageShrinkService',
) {
  static make(util: UtilApi, disks: StorageDisks, deploy: Deploy): StorageShrink {
    const asked = (cmd: string[]): Effect.Effect<[number, string], Fails> => util.run(cmd, { check: false });

    const removed = (path: string): Effect.Effect<void> =>
      Effect.sync(() => {
        unlinkSync(path);
      });

    const runningStacks = (cfg: Cluster, u: Unit): Effect.Effect<string[], Fails> =>
      Effect.gen(function* listing() {
        const running: string[] = [];
        for (const s of u.stacks) {
          if ((yield* deploy.stackContainers(cfg, s)).some((c) => c.state === 'running')) running.push(s);
        }
        return running;
      });

    const rollBack = (img: string): Effect.Effect<void, Fails> =>
      Effect.gen(function* rolling() {
        const undo = undoFile(img);
        if ((yield* asked(['e2fsck', '-f', '-n', img]))[0] === 0) {
          yield* removed(undo);
          return;
        }
        yield* util.run(['e2undo', undo, img]);
        const [rc, out] = yield* asked(['e2fsck', '-f', '-p', img]);
        if (rc >= 4) return yield* new Failed(`${img} needs a manual e2fsck after rolling back: ${out.slice(-300)}`);
        yield* removed(undo);
      });

    const fsBytes = (img: string): Effect.Effect<number, Fails> =>
      Effect.flatMap(asked(['dumpe2fs', '-h', img]), ([, out]) =>
        Effect.try({ try: () => superblockBytes(out, img), catch: (error) => error as Failed }),
      ); // dumpe2fs prints the superblock even when it fails further on

    const shrinkLive = (u: Unit, want: number): Effect.Effect<void, Fails> =>
      Effect.gen(function* shrinking() {
        const dev = yield* disks.loopDevice(u.image);
        if (!dev || !(yield* util.isMount(u.mount)))
          return yield* new Failed(`${u.name} disk is not mounted; it shrinks live on an apply once it is`);
        const [rc, out] = yield* asked(['btrfs', 'filesystem', 'resize', String(want), u.mount]);
        if (rc) return yield* new Failed(`${u.name} disk was not shrunk (its data is as it was): ${out.slice(-300)}`);
        yield* disks.truncate(u.image, want); // the filesystem ends here now
        yield* util.run(['losetup', '-c', dev]);
      });

    const bringBack = (
      cfg: Cluster,
      u: Unit,
      running: string[],
      held: string[],
      intact: boolean,
      wasMounted: boolean,
      quiet: Plan,
    ): Effect.Effect<void, Fails> =>
      Effect.gen(function* bringing() {
        const { image: img, mount: mnt } = u;
        if (intact && wasMounted && !(yield* util.isMount(mnt))) {
          const [rc, out] = yield* asked(['mount', '-o', yield* disks.mountOptions(img), img, mnt]);
          if (rc) yield* util.warn(`${u.name} disk could not be mounted again: ${out.slice(-300)}`);
        }
        if (held.length) {
          const [rc, out] = yield* asked(['docker', 'start', ...held]);
          if (rc)
            yield* util.warn(
              `could not start ${held.join(', ')} again: ${out.slice(-300)}; run docker start ${held.join(' ')}`,
            );
        }
        if (!intact) return;
        if (wasMounted && !(yield* util.isMount(mnt))) {
          if (running.length)
            yield* util.warn(
              `${running.join(', ')} stay stopped: ${mnt} is not mounted (agentctl apply mounts it and starts them)`,
            );
          return;
        }
        for (const s of running) {
          yield* deploy.start(cfg, s, quiet).pipe(
            Effect.catchIf(
              (error): error is Failed => error instanceof Failed,
              (error) => util.warn(`${s} could not be started again: ${error.message}`),
            ),
          );
        }
      });

    const shrinkOffline = (cfg: Cluster, u: Unit, want: number): Effect.Effect<void, Fails> =>
      Effect.gen(function* offline() {
        const { image: img, mount: mnt } = u;
        const undo = undoFile(img);
        const quiet = new Plan(false, util);
        const running = yield* runningStacks(cfg, u);
        const wasMounted = yield* util.isMount(mnt);
        let intact = true;
        let held: string[] = [];

        // the filesystem shrunk with its undo file, checked, and rolled back when anything after the resize fails
        const resized = Effect.gen(function* resizing() {
          // Through a loop device, which resize2fs cannot cut: the image's tail holds the old copies of moved blocks
          // until the end, and the undo file only records overwritten ones.
          const dev = (yield* util.run(['losetup', '--find', '--show', img]))[1].trim();
          yield* util
            .run(['resize2fs', '-z', undo, dev, `${Math.floor(want / 1024)}K`]) // refuses, changing nothing, if it won't fit
            .pipe(Effect.ensuring(Effect.ignore(asked(['losetup', '-d', dev]))));
          const [rc2, out2] = yield* asked(['e2fsck', '-f', '-n', img]);
          if (rc2) return yield* new Failed(`the shrunk filesystem did not check clean: ${out2.slice(-300)}`);
          if ((yield* fsBytes(img)) > want)
            return yield* new Failed(`the filesystem is still larger than ${Math.floor(want / GIB)} GiB`);
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* undoing() {
              if (error instanceof Failed && (yield* util.exists(undo))) {
                intact = false;
                yield* rollBack(img);
                intact = true;
              }
              return yield* Effect.fail(error);
            }),
          ),
        );

        const working = Effect.gen(function* stopping() {
          for (const s of running) yield* deploy.stop(cfg, s, quiet);
          yield* disks.waitStopped(cfg, running);
          if (wasMounted) {
            held = yield* disks.holders(mnt); // just those containers (the hub), not their whole stack: the edge and gate stay up
            if (held.length) yield* util.run(['docker', 'stop', ...held]);
            yield* disks.unmount(mnt, img); // fails while anything still holds a file there, before anything changed
          }
          const [rc, out] = yield* asked(['e2fsck', '-f', '-p', img]);
          if (rc >= 4) return yield* new Failed(`${img} needs a manual e2fsck: ${out.slice(-300)}`);
          if (yield* util.exists(undo)) yield* removed(undo); // resize2fs will not overwrite one; the check above found the filesystem whole
          yield* resized;
          yield* removed(undo);
          yield* disks.truncate(img, want); // past the end of the checked filesystem
        }).pipe(
          Effect.catchIf(
            (error): error is Failed => error instanceof Failed,
            (error) =>
              Effect.gen(function* warning() {
                yield* util.warn(`${u.name} disk was not shrunk; its data is as it was: ${error.message}`);
                // oxlint-disable-next-line typescript/no-unnecessary-condition -- a failed rollBack above leaves it false
                if (!intact)
                  yield* util.warn(
                    `${img} could not be rolled back: it stays unmounted with ${undo}; run e2undo ${undo} ${img} by hand`,
                  );
              }),
          ),
        );

        const done = yield* Effect.exit(working);
        yield* bringBack(cfg, u, running, held, intact, wasMounted, quiet);
        return yield* done;
      });

    return {
      shrink: (cfg, u, have, want, plan) =>
        Effect.gen(function* shrinking() {
          const use = (yield* util.isMount(u.mount)) ? yield* disks.usage(u.mount) : null;
          if (use === null) {
            yield* util.warn(
              `${u.name} disk is not mounted, so its data cannot be measured; it shrinks on an apply once it is`,
            );
            return;
          }
          const least = Math.ceil(Math.floor(use.used * HEADROOM) / GIB) * GIB;
          const target = Math.max(want, least);
          if (have - target < GIB) {
            // not worth stopping anyone for
            if (target > want)
              yield* util.warn(
                `${u.name} disk holds ${gib0(use.used)} GiB, so it stays ${Math.floor(have / GIB)} GiB, not ${u.size}`,
              );
            return;
          }
          const lower = `${u.name} disk holds ${gib0(use.used)} GiB, so it shrinks to ${Math.floor(target / GIB)} GiB, not ${u.size}`;
          if ((yield* disks.fsType(u.image)) === 'btrfs') {
            // live: nobody stops, and a shrink that won't fit changes nothing
            if (target > want) yield* util.warn(lower);
            yield* plan.change(
              `shrink the ${u.name} disk ${Math.floor(have / GIB)} -> ${Math.floor(target / GIB)} GiB (live)`,
              null,
              shrinkLive(u, target),
            );
            return;
          }
          const busy: string[] = [];
          for (const a of cfg.agents) {
            if (u.stacks.includes(`agentlab-agent-${a.id}`) && (yield* deploy.agentBusy(cfg, a))) busy.push(a.id);
          }
          if (busy.length) {
            yield* util.warn(`${u.name} disk: ${busy.join(', ')} mid-turn, so it shrinks on the next apply`);
            return;
          }
          const room = 2 * Math.min(use.used, have - target) + GIB;
          const hostUse = yield* disks.usage(dirname(u.image));
          const free = hostUse ? hostUse.avail : 0;
          if (free < room) {
            yield* util.warn(
              `${u.name} disk: shrinking it safely needs ${gib0(room)} GiB free on the host, which has ${gib0(free)}`,
            );
            return;
          }
          if (target > want) yield* util.warn(lower);
          const stops = u.stacks.length ? ` (stops ${u.stacks.join(', ')} for a few minutes)` : '';
          yield* plan.change(
            `shrink the ${u.name} disk ${Math.floor(have / GIB)} -> ${Math.floor(target / GIB)} GiB${stops}`,
            null,
            shrinkOffline(cfg, u, target),
          );
        }),
      shrinkLive,
      shrinkOffline,
      bringBack,
      rollBack,
      fsBytes,
    };
  }

  static layer: Layer.Layer<StorageShrinkService, never, Util | StorageDisksService | StacksDeployService> =
    Layer.effect(
      StorageShrinkService,
      Effect.gen(function* made() {
        return StorageShrinkService.of(
          StorageShrinkService.make(yield* Util, yield* StorageDisksService, yield* StacksDeployService),
        );
      }),
    );
}
