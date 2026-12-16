// The new btrfs image of a conversion (<image>.btrfs), mounted beside the disk (<mount>.btrfs) while it is filled: made
// the first time, the same one (its copy so far) after an interruption.
import { gigabytes } from '@agentlab/core/size-rules';
import { Context, Effect, Layer } from 'effect';
import { mkdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { Failed, Util, type UtilApi } from '@/core/util.ts';
import { StorageCopierService, type StorageCopier } from './copier.service.ts';
import { StorageDisksService, type StorageDisks } from './disks.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { copyCommand, COPY_FOR_S, progressBytes, WATCH_S, type Stage } from './utils/convert.ts';
import { MOUNT_OPTIONS } from './utils/disks.ts';

// Hears how far a copy got (bytes so far, seconds into the pass) at every watch.
export type Seen = (copied: number, seconds: number) => Effect.Effect<void>;

export interface StorageStaged {
  // the image made (formatted, the size of the disk's) when it is not there or is not btrfs, and mounted
  ready(s: Stage): Effect.Effect<void, Fails>;
  // removes a half-made image (formatting failed, so not btrfs) and only that: never a copy so far, a mounted image, or
  // the live disk
  discardUnmade(s: Stage): Effect.Effect<void, Fails>;
  // the disk's files into the new image, exactly, stopped the moment the host has `floor` bytes or less free (0: no
  // watch), and then the image is dropped to give its space back; rsync's 24 (a file vanished while it copied) is fine
  // on a live pass
  copy(s: Stage, del: boolean, floor: number, seen?: Seen): Effect.Effect<void, Fails>;
  // gone: unmounted and deleted, its space back to the host
  drop(s: Stage): Effect.Effect<void, Fails>;
}

export class StorageStagedService extends Context.Service<StorageStagedService, StorageStaged>()(
  'agentlab/storage/StorageStagedService',
) {
  static make(util: UtilApi, disks: StorageDisks, copier: StorageCopier): StorageStaged {
    const dropped = (s: Stage): Effect.Effect<void, Fails> =>
      Effect.gen(function* dropping() {
        if (yield* util.isMount(s.mount)) yield* util.run(['umount', '--lazy', s.mount], { check: false });
        yield* Effect.sync(() => {
          try {
            unlinkSync(s.image);
          } catch {
            // gone already
          }
          try {
            rmdirSync(s.mount);
          } catch {
            // gone already
          }
        });
      });

    const copy = (s: Stage, del: boolean, floor: number, seen?: Seen): Effect.Effect<void, Fails> =>
      Effect.gen(function* copying() {
        if (!(yield* util.isMount(s.mount))) return yield* new Failed(`${s.image} is not mounted at ${s.mount}`); // never the host's disk
        const proc = yield* copier.copy(copyCommand(s, del));
        const now: { got: number; code: number | null } = { got: 0, code: null };
        const reading = yield* Effect.sync(() =>
          proc.lines((text) => {
            const n = progressBytes(text);
            if (n !== null) now.got = n;
          }),
        );
        const errors = yield* Effect.sync(() => proc.errors());
        yield* Effect.sync(() => {
          void proc.exited.then((c) => {
            now.code = c;
          });
        });
        const exited = Effect.promise(() => proc.exited);
        const stopped = Effect.gen(function* stopping() {
          yield* Effect.sync(() => {
            proc.kill();
          });
          yield* exited;
        });
        let waited = 0;
        for (;;) {
          yield* Effect.promise(() => Promise.resolve()); // lets the exit callback run
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- set by proc.exited's callback above
          if (now.code !== null) break;
          if (seen) yield* seen(now.got, waited);
          const hostUse = yield* disks.usage(s.host);
          if (floor && (hostUse === null || hostUse.avail <= floor)) {
            yield* stopped;
            yield* dropped(s);
            return yield* new Failed(
              `the host came down to its reserve (${gigabytes(floor, 0)} GiB free): the copy was dropped`,
            );
          }
          if (waited > COPY_FOR_S) {
            yield* stopped;
            return yield* new Failed('the copy ran too long');
          }
          yield* Effect.race(util.sleep(WATCH_S), Effect.asVoid(exited));
          waited += WATCH_S;
        }
        yield* Effect.promise(() => reading);
        const rc = yield* exited;
        if (rc && !(rc === 24 && !del))
          return yield* new Failed(
            `copying ${s.src} failed (${rc}): ${(yield* Effect.promise(() => errors)).slice(-300)}`,
          );
      });

    return {
      ready: (s) =>
        Effect.gen(function* readying() {
          if (!(yield* util.exists(s.image)) || (yield* disks.fsType(s.image)) !== 'btrfs') {
            yield* Effect.sync(() => {
              try {
                unlinkSync(s.image);
              } catch {
                // none yet
              }
            });
            yield* disks.create(s.image, yield* Effect.sync(() => statSync(s.old).size), s.name, 'btrfs');
          }
          if (!(yield* util.isMount(s.mount))) {
            yield* Effect.sync(() => {
              mkdirSync(s.mount, { recursive: true });
            });
            yield* util.run(['modprobe', 'btrfs'], { check: false });
            yield* util.run(['mount', '-o', MOUNT_OPTIONS.btrfs, s.image, s.mount]);
          }
        }),
      discardUnmade: (s) =>
        Effect.gen(function* discarding() {
          if (
            (yield* util.isFile(s.image)) &&
            !(yield* util.isMount(s.mount)) &&
            (yield* disks.fsType(s.image)) !== 'btrfs'
          ) {
            yield* Effect.sync(() => {
              unlinkSync(s.image);
            });
          }
        }),
      copy,
      drop: dropped,
    };
  }

  static layer: Layer.Layer<StorageStagedService, never, Util | StorageDisksService | StorageCopierService> =
    Layer.effect(
      StorageStagedService,
      Effect.gen(function* made() {
        return StorageStagedService.of(
          StorageStagedService.make(yield* Util, yield* StorageDisksService, yield* StorageCopierService),
        );
      }),
    );
}
