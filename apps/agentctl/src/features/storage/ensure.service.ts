// What apply does about the disks: create, grow, shrink and mount each one, and make the agents' folders on them.
import { GIB } from '@agentlab/core/size-rules';
import { Context, Effect, Layer } from 'effect';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { sizeBytes, Util, type Plan, type UtilApi } from '@/core/util.ts';
import { StorageDisksService, type StorageDisks } from './disks.service.ts';
import { StorageShrinkService, type StorageShrink } from './shrink.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { SUBDIRS, undoFile, type Unit } from './utils/disks.ts';

export interface StorageEnsure {
  // plan what the disk needs; true when it is ext4 and the config wants btrfs: it is to be converted
  ensureUnit(cfg: Cluster, u: Unit, plan: Plan): Effect.Effect<boolean, Fails>;
  // plan the disks and the agents' folders; the disks to convert to btrfs (apply starts the conversion on each)
  ensure(cfg: Cluster, plan: Plan): Effect.Effect<Unit[], Fails>;
}

export class StorageEnsureService extends Context.Service<StorageEnsureService, StorageEnsure>()(
  'agentlab/storage/StorageEnsureService',
) {
  static make(util: UtilApi, disks: StorageDisks, shrink: StorageShrink): StorageEnsure {
    const ensureUnit = (cfg: Cluster, u: Unit, plan: Plan): Effect.Effect<boolean, Fails> =>
      Effect.gen(function* ensuring() {
        const { image: img, mount: mnt } = u;
        const want = sizeBytes(u.size);
        const mountIt = plan.change(`mount the ${u.name} disk at ${mnt}`, null, disks.mount(img, mnt));
        if (!(yield* util.exists(img))) {
          if (yield* util.isMount(mnt)) {
            yield* util.warn(`${mnt} is already a mount but ${img} does not exist; leaving it alone`);
            return false;
          }
          const fs = cfg.storage.filesystem;
          yield* plan.change(
            `create the ${u.size} ${u.name} disk (${img}, ${fs})`,
            null,
            disks.create(img, want, u.name, fs),
          );
        } else if (
          (yield* disks.fsType(img)) === 'ext4' &&
          cfg.storage.filesystem === 'btrfs' &&
          !(yield* util.exists(undoFile(img)))
        ) {
          if (!(yield* util.isMount(mnt))) yield* mountIt;
          return true; // resized, if asked, once it is btrfs: live
        } else if (yield* util.exists(undoFile(img))) {
          if (yield* util.isMount(mnt)) {
            yield* util.warn(`${undoFile(img)} is left from a shrink, but ${mnt} is mounted; leaving both alone`);
            return false;
          }
          yield* plan.change(`roll back the interrupted shrink of the ${u.name} disk`, null, shrink.rollBack(img));
        } else {
          const have = yield* Effect.sync(() => statSync(img).size);
          if (want > have) {
            yield* plan.change(
              `grow the ${u.name} disk ${Math.floor(have / GIB)} -> ${Math.floor(want / GIB)} GiB`,
              null,
              disks.grow(img, mnt, want),
            );
          } else if (want < have && u.name === 'pool') {
            // the shared pool holds everyone's agents and never shrinks by itself
            yield* util.warn(
              `the pool disk is ${Math.floor(have / GIB)} GiB, more than [storage] budget (${u.size}); left as it is`,
            );
          } else if (want < have) {
            yield* shrink.shrink(cfg, u, have, want, plan);
          }
        }
        if (yield* util.isMount(mnt)) {
          const dev = (yield* util.exists(img)) ? yield* disks.loopDevice(img) : null;
          if (dev === null || (yield* disks.mountedFrom(mnt)) !== dev) {
            const from = yield* disks.mountedFrom(mnt);
            yield* util.warn(`${mnt} is mounted from ${from || 'something else'}, not ${img}; leaving it alone`);
          }
          return false;
        }
        yield* mountIt;
        return false;
      });

    return {
      ensureUnit,
      ensure: (cfg, plan) =>
        Effect.gen(function* ensuring() {
          const toConvert: Unit[] = [];
          for (const u of yield* disks.units(cfg)) if (yield* ensureUnit(cfg, u, plan)) toConvert.push(u);
          for (const a of cfg.agents) {
            for (const sub of ['', ...SUBDIRS]) {
              const path = sub ? join(a.path, sub) : a.path;
              if (!(yield* util.isDir(path))) yield* plan.change(`create ${path}`, null, disks.ownedDir(a.path, sub));
            }
          }
          return toConvert;
        }),
    };
  }

  static layer: Layer.Layer<StorageEnsureService, never, Util | StorageDisksService | StorageShrinkService> =
    Layer.effect(
      StorageEnsureService,
      Effect.gen(function* made() {
        return StorageEnsureService.of(
          StorageEnsureService.make(yield* Util, yield* StorageDisksService, yield* StorageShrinkService),
        );
      }),
    );
}
