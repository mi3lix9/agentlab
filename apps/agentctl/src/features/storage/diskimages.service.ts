// `agentctl disk list | peek | remove`: the images in <data>/disks, and what to do with one no agent uses.
import { errorText } from '@agentlab/platform/utils/text';
import { Cause, Context, Effect, Layer } from 'effect';
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { Failed, Needs, Util, type UtilApi } from '@/core/util.ts';
import { PrivilegesFoldersService } from '@/features/privileges/index.ts';
import { StorageDisksService, type StorageDisks } from './disks.service.ts';
import { StorageEventsService, type StorageEvents } from './events.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import {
  agentsOn,
  compact,
  gib,
  day,
  peekFolders,
  peekPath,
  PEEK_DEPTH,
  showLine,
  type Folder,
  type Image,
  type Peek,
} from './utils/diskimages.ts';

export interface StorageDiskimages {
  // every <person>.img in <data>/disks (a conversion's <name>.img.btrfs copy is the conversion's own)
  listing(cfg: Cluster): Effect.Effect<Image[]>;
  orphans(cfg: Cluster): Effect.Effect<Image[]>;
  // `agentctl disk list`
  show(cfg: Cluster): Effect.Effect<{ images: Image[] }>;
  // `agentctl disk remove <person>`: an image no agent uses, deleted (or moved into `archive`)
  remove(
    cfg: Cluster,
    name: string,
    yes?: boolean,
    dry?: boolean,
    archive?: string | null,
  ): Effect.Effect<Image, Fails>;
  // `agentctl disk peek <person>`: an unused image's top folders and their sizes, read through a read-only mount that is
  // gone again after; saved for the hub's Storage page too
  peek(cfg: Cluster, name: string): Effect.Effect<Peek, Fails>;
}

export class StorageDiskimagesService extends Context.Service<StorageDiskimagesService, StorageDiskimages>()(
  'agentlab/storage/StorageDiskimagesService',
) {
  static make(util: UtilApi, disks: StorageDisks, events: StorageEvents): StorageDiskimages {
    const privileged = PrivilegesFoldersService.make(util);
    const listing = (cfg: Cluster): Effect.Effect<Image[]> =>
      Effect.gen(function* listing() {
        const folder = `${cfg.data}/disks`;
        const names = (yield* util.isDir(folder))
          ? yield* Effect.sync(() =>
              readdirSync(folder)
                .filter((n) => n.endsWith('.img'))
                .sort(),
            )
          : [];
        return yield* Effect.sync(() =>
          names.map((n): Image => {
            const path = join(folder, n);
            const st = statSync(path);
            const name = n.slice(0, -'.img'.length);
            return {
              person: name,
              path,
              real: st.blocks * 512,
              size: st.size,
              changed: st.mtimeMs / 1000,
              agents: agentsOn(cfg, name, path),
            };
          }),
        );
      });

    // the image `name`, when no configured agent uses it; else Failed saying why not
    const orphan = (cfg: Cluster, name: string): Effect.Effect<Image, Failed> =>
      Effect.gen(function* finding() {
        const image = (yield* listing(cfg)).find((i) => i.person === name);
        if (!image) return yield* new Failed(`no disk image ${cfg.data}/disks/${name}.img`);
        if (image.agents.length)
          return yield* new Failed(`the ${name} disk is used by ${image.agents.join(', ')}: remove those agents first`);
        return image;
      });

    // unmounted (its own mount point, left by its person's last agent) and detached, unless something has files open on
    // it: then Failed, nothing touched
    const free = (cfg: Cluster, image: Image): Effect.Effect<void, Fails> =>
      Effect.gen(function* freeing() {
        const mnt = `${cfg.data}/people/${image.person}`;
        if (yield* util.isMount(mnt)) {
          const [rc, users] = yield* util.run(['fuser', '-m', mnt], { check: false });
          if (rc === 0 && users.trim())
            return yield* new Failed(`${mnt} is in use (pids ${users.trim()}): nothing was changed`);
          yield* disks.unmount(mnt, image.path);
        }
        if (yield* disks.loopDevice(image.path))
          return yield* new Failed(
            `${image.path} is still attached to a loop device (losetup -j): nothing was changed`,
          );
        const [rc, users] = yield* util.run(['fuser', image.path], { check: false });
        if (rc === 0 && users.trim())
          return yield* new Failed(`${image.path} is open (pids ${users.trim()}): nothing was changed`);
      });

    return {
      listing,
      orphans: (cfg) => Effect.map(listing(cfg), (rows) => rows.filter((i) => !i.agents.length)),
      show: (cfg) =>
        Effect.gen(function* showing() {
          const rows = yield* listing(cfg);
          for (const i of rows) yield* util.say(showLine(i));
          return { images: rows };
        }),
      remove: (cfg, name, yes = false, dry = false, archive = null) =>
        Effect.gen(function* removing() {
          const image = yield* orphan(cfg, name);
          const what = `${image.path} (${gib(image.real)} on disk, last changed ${day(image.changed)})`;
          yield* util.say(`  ${archive ? 'move' : 'DELETE'} ${what}${archive ? ` into ${archive}` : ''}`);
          if (archive) yield* privileged.requireRootOnly('the archive folder', archive);
          if (dry) return image;
          if (!yes)
            return yield* new Needs(`this ${archive ? 'moves' : 'deletes'} the ${name} disk: re-run with --yes`);
          yield* util.needRoot('agentctl disk remove');
          const done = yield* Effect.gen(function* taking() {
            yield* free(cfg, image);
            if (archive) {
              yield* Effect.sync(() => {
                mkdirSync(archive, { recursive: true });
              });
              const to = join(archive, `${name}-${compact(new Date((yield* util.now) * 1000))}.img`);
              yield* util.run(['mv', '--', image.path, to]);
              return `${name} disk archived to ${to}`;
            }
            yield* Effect.sync(() => {
              unlinkSync(image.path);
            });
            return `${name} disk deleted`;
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* failing() {
                const error = Cause.squash(cause);
                // on the hub's feed too: it may have been asked for there
                yield* events.event(cfg, `${name} disk not removed`, errorText(error).slice(0, 300), false);
                const failed = new Failed(`the ${name} disk was not removed: ${errorText(error)}`);
                failed.cause = error;
                return yield* failed;
              }),
            ),
          );
          yield* Effect.sync(() => {
            try {
              rmdirSync(`${cfg.data}/people/${name}`); // its empty mount point
            } catch {
              // not there, or not empty
            }
            try {
              unlinkSync(`${cfg.data}/state/convert-${name}.json`); // a finished conversion's record
            } catch {
              // none
            }
          });
          yield* events.event(cfg, done, `${gib(image.real)} given back to the host`);
          yield* util.say(`  ${done}`);
          return image;
        }),
      peek: (cfg, name) =>
        Effect.gen(function* peeking() {
          const image = yield* orphan(cfg, name);
          yield* util.needRoot('agentctl disk peek');
          yield* free(cfg, image); // never a second mount of a filesystem that is live somewhere
          const mnt = yield* Effect.sync(() => mkdtempSync(join(tmpdir(), `agentlab-peek-${name}-`)));
          const folders: Folder[] = [];
          let fs = '';
          yield* Effect.gen(function* mounted() {
            fs = yield* disks.fsType(image.path);
            const opts = fs === 'ext4' ? 'loop,ro,noload' : 'loop,ro'; // noload: never replays an ext4 journal
            yield* util.run(['mount', '-o', opts, image.path, mnt]);
            const [, out] = yield* util
              .run(['du', '-x', '-B1', `--max-depth=${PEEK_DEPTH}`, mnt], { check: false, timeout: 600 })
              .pipe(Effect.ensuring(Effect.ignore(util.run(['umount', mnt], { check: false }))));
            folders.push(...peekFolders(out, mnt));
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                try {
                  rmdirSync(mnt);
                } catch {
                  // still mounted: left for a person to look at
                }
              }),
            ),
          );
          folders.sort((a, b) => b.bytes - a.bytes);
          const got: Peek = { person: name, at: yield* util.now, fs, folders: folders.slice(0, 40) };
          yield* Effect.sync(() => {
            mkdirSync(resolve(peekPath(cfg, name), '..'), { recursive: true });
          });
          yield* util.writeJson(peekPath(cfg, name), got);
          for (const x of folders.slice(0, 20)) yield* util.say(`  ${gib(x.bytes).padStart(10)}  ${x.path}`);
          return got;
        }),
    };
  }

  static layer: Layer.Layer<StorageDiskimagesService, never, Util | StorageDisksService | StorageEventsService> =
    Layer.effect(
      StorageDiskimagesService,
      Effect.gen(function* made() {
        return StorageDiskimagesService.of(
          StorageDiskimagesService.make(yield* Util, yield* StorageDisksService, yield* StorageEventsService),
        );
      }),
    );
}
