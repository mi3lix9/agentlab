// What apply and doctor do about the folders kept in the agents' pool (their kinds, the move and the units are in
// utils/poolfolders.ts; the move itself is poolmove.service.ts): each in the pool and bound in place, what agentlab-disks
// mounts at boot, and the drop-ins that make a unit wait for its folder.
import { caps, gb, PART_OF, type PoolFolderName } from '@agentlab/core/storage';
import { du } from '@agentlab/platform/storage/measure';
import { Context, Effect, Layer } from 'effect';
import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { sizeBytes, Util, type Plan, type UtilApi } from '@/core/util.ts';
import type { Checks } from '@/features/stacks/index.ts';
import { StorageDisksService, type StorageDisks } from './disks.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import {
  beforePool,
  dropInPath,
  dropInText,
  foldersOf,
  jobUnit,
  moveJob,
  mountsPath,
  mountsText,
  notBtrfs,
  notMounted,
  notSharedPool,
  pool,
  ROOTS,
  SYSTEMD,
  tooBig,
  type PoolFolder,
  type PoolRoots,
} from './utils/poolfolders.ts';

// where things are on this host and how a folder's bytes are counted (a test points them at its own)
export interface PoolPlaces {
  systemd: string;
  roots: PoolRoots;
  bytes: (path: string) => number;
}

export interface StoragePoolfolders {
  // each folder agentlab keeps in the pool (those used only inside it have no path)
  folders(cfg: Cluster): Effect.Effect<PoolFolder[]>;
  // why nothing can live in the pool here, or '': it must be a shared pool image, mounted, and btrfs
  notInPool(cfg: Cluster): Effect.Effect<string, Fails>;
  // why `f` (`bytes` on disk) can't move into the pool now, or ''
  refused(cfg: Cluster, f: PoolFolder, bytes: number): Effect.Effect<string, Fails>;
  // bytes on disk of a folder
  bytes(path: string): Effect.Effect<number>;
  // whether the folder holds files
  hasFiles(dir: string): Effect.Effect<boolean>;
  // the job moving the folder is running
  jobActive(name: string): Effect.Effect<boolean, Fails>;
  // what agentlab-disks mounts at boot, as written to mountsPath
  mountsList(cfg: Cluster): Effect.Effect<string, Fails>;
  writeMounts(cfg: Cluster, plan: Plan): Effect.Effect<void, Fails>;
  // on apply: each folder in the pool and bound in place; a new one made there, one that holds files handed to its job.
  // The names whose job will move them once this agentctl is done
  ensure(cfg: Cluster, plan: Plan, configPath: string): Effect.Effect<Set<PoolFolderName>, Fails>;
  // once the folder is in the pool and bound, each unit that uses it waits for it
  dropIns(f: PoolFolder, plan: Plan): Effect.Effect<void, Fails>;
  // doctor: each folder in the pool and bound, its size against its share of the pool (a soft cap: a warning past it),
  // and what a move left behind
  checks(cfg: Cluster, c: Checks): Effect.Effect<void, Fails>;
}

export class StoragePoolfoldersService extends Context.Service<StoragePoolfoldersService, StoragePoolfolders>()(
  'agentlab/storage/StoragePoolfoldersService',
) {
  static make(util: UtilApi, disks: StorageDisks, given?: Partial<PoolPlaces>): StoragePoolfolders {
    const places: PoolPlaces = { systemd: SYSTEMD, roots: ROOTS, bytes: du, ...given };
    const asked = (cmd: string[]): Effect.Effect<[number, string], Fails> => util.run(cmd, { check: false });

    const folders = (cfg: Cluster): Effect.Effect<PoolFolder[]> => Effect.sync(() => foldersOf(cfg, places.roots));

    const bytes = (path: string): Effect.Effect<number> => Effect.sync(() => places.bytes(path));

    const lexists = (p: string): Effect.Effect<boolean> =>
      Effect.sync(() => {
        try {
          lstatSync(p);
          return true;
        } catch {
          return false;
        }
      });

    const hasFiles = (dir: string): Effect.Effect<boolean> =>
      Effect.flatMap(util.isDir(dir), (is) => Effect.sync(() => is && readdirSync(dir).length > 0));

    const jobActive = (name: string): Effect.Effect<boolean, Fails> =>
      Effect.map(asked(['systemctl', 'is-active', jobUnit(name)]), ([, out]) => {
        const state = out.trim();
        return state === 'active' || state === 'activating';
      });

    const notInPool = (cfg: Cluster): Effect.Effect<string, Fails> =>
      Effect.gen(function* checking() {
        const off = notSharedPool(cfg);
        if (off) return off;
        if (!(yield* util.isMount(pool(cfg)))) return notMounted(cfg);
        return notBtrfs(yield* disks.mountFs(pool(cfg)));
      });

    const refused = (cfg: Cluster, f: PoolFolder, size: number): Effect.Effect<string, Fails> =>
      Effect.gen(function* refusing() {
        if (yield* lexists(beforePool(f)))
          return `${beforePool(f)} is left from an earlier move: look in it and remove it first`;
        const tools: string[] = [];
        for (const t of ['btrfs', 'rsync', 'findmnt']) if (!(yield* util.which(t))) tools.push(t);
        if (tools.length) return `${tools.join(', ')} not installed (btrfs-progs, rsync, util-linux)`;
        const [, mounts] = yield* asked(['findmnt', '-rn', '-o', 'TARGET']);
        const inside = mounts.split('\n').filter((m) => m.startsWith(`${f.path}/`));
        if (inside.length) return `${inside.join(', ')} mounted inside it would stay behind: unmount them first`;
        const held = f.containers ? [] : yield* disks.holders(f.path);
        if (held.length) return `running containers use it (${held.join(', ')}): stop them first`;
        return tooBig(size, (yield* disks.usage(pool(cfg)))?.avail ?? 0);
      });

    const mountsList = (cfg: Cluster): Effect.Effect<string, Fails> =>
      Effect.gen(function* listing() {
        return mountsText(cfg, yield* disks.units(cfg), foldersOf(cfg, places.roots));
      });

    const bind = (f: PoolFolder): Effect.Effect<void, Fails> =>
      Effect.gen(function* binding() {
        yield* Effect.sync(() => {
          mkdirSync(f.path, { recursive: true, mode: 0o700 });
        });
        yield* util.run(['mount', '--bind', f.sub, f.path]);
      });

    const dropIns = (f: PoolFolder, plan: Plan): Effect.Effect<void, Fails> =>
      Effect.gen(function* dropping() {
        if (!f.path || !(yield* util.exists(f.sub))) return;
        for (const unit of f.units) {
          const legacy = `${places.systemd}/${unit}.d/20-pool-folder.conf`; // the host agent's, from before each folder had its own
          if (yield* util.exists(legacy))
            yield* plan.change(
              `remove ${legacy}`,
              null,
              Effect.sync(() => {
                rmSync(legacy);
              }),
            );
          const path = dropInPath(places.systemd, unit, f);
          if (!(yield* util.differs(path, dropInText(f)))) continue;
          yield* plan.change(
            `write ${path} (${unit} waits for ${f.path} at boot)`,
            null,
            Effect.gen(function* writing() {
              yield* util.writeAtomic(path, dropInText(f));
              yield* util.run(['systemctl', 'daemon-reload']);
            }),
          );
        }
      });

    return {
      folders,
      notInPool,
      refused,
      bytes,
      hasFiles,
      jobActive,
      mountsList,
      writeMounts: (cfg, plan) =>
        Effect.gen(function* writing() {
          const path = mountsPath(cfg);
          const text = yield* mountsList(cfg);
          if (!(yield* util.differs(path, text))) return;
          yield* plan.change(
            `write ${path} (what agentlab-disks mounts at boot)`,
            null,
            Effect.gen(function* mounts() {
              yield* Effect.sync(() => {
                mkdirSync(dirname(path), { recursive: true });
              });
              yield* util.writeAtomic(path, text);
            }),
          );
        }),
      ensure: (cfg, plan, configPath) =>
        Effect.gen(function* ensuring() {
          const moving = new Set<PoolFolderName>();
          if (yield* notInPool(cfg)) return moving; // doctor says why
          for (const f of yield* folders(cfg)) {
            if ((yield* util.exists(f.sub)) || !f.path || !(yield* hasFiles(f.path))) {
              if (!(yield* util.exists(f.sub))) {
                yield* plan.change(
                  f.path
                    ? `make ${f.path} a folder in the agents' pool (${f.sub})`
                    : `make the ${f.name} folder in the agents' pool (${f.sub})`,
                  null,
                  Effect.gen(function* making() {
                    yield* Effect.sync(() => {
                      mkdirSync(dirname(f.sub), { recursive: true, mode: 0o700 });
                    });
                    yield* util.run(['btrfs', 'subvolume', 'create', f.sub]);
                    if (f.path) yield* bind(f);
                  }),
                );
              } else if (f.path && !(yield* util.isMount(f.path))) {
                if (yield* hasFiles(f.path)) {
                  yield* util.warn(
                    `${f.path} holds files but is not bound to its folder in the pool (${f.sub}): move them aside, then apply`,
                  );
                  continue;
                }
                yield* plan.change(`bind ${f.sub} at ${f.path}`, null, bind(f));
              }
              yield* dropIns(f, plan);
              continue;
            }
            if (yield* jobActive(f.name)) {
              yield* util.say(`  ${f.path} is moving into the agents' pool (journalctl -u ${jobUnit(f.name)})`);
              moving.add(f.name);
              continue;
            }
            const size = yield* bytes(f.path);
            const why = yield* refused(cfg, f, size);
            if (why) {
              yield* util.warn(`${f.path} stays outside the agents' pool: ${why}`);
              continue;
            }
            const cmd = moveJob(configPath, f.name);
            const stopping = [...f.stop, ...(f.containers ? ['the containers that use it'] : [])];
            const stops = stopping.length ? `, stops ${stopping.join(' and ')} for the last changes` : '';
            const got = yield* plan.change(
              `move ${f.path} (${gb(size)}) into the agents' pool once this agentctl is done: ${jobUnit(f.name)} copies it` +
                `${stops}, checks the copy and binds it in place; the folder stays as ${beforePool(f)} ` +
                `(journalctl -u ${jobUnit(f.name)})`,
              null,
              Effect.gen(function* starting() {
                const [rc, out] = yield* asked(cmd);
                if (rc) yield* util.warn(`${f.path} did not start moving into the pool: ${out.slice(-300)}`);
                return rc === 0;
              }),
            );
            if (plan.dry) yield* util.say(`      ${cmd.join(' ')}`);
            if (plan.dry || got === true) moving.add(f.name);
          }
          return moving;
        }),
      dropIns,
      checks: (cfg, c) =>
        Effect.gen(function* checking() {
          const off = yield* notInPool(cfg);
          if (off) {
            c.add('pool-folders', false, `agentlab's folders stay outside the agents' pool: ${off}`, '', 'info');
            return;
          }
          if (!(yield* util.isRoot)) {
            c.sudo('pool-folders', "the folders kept in the agents' pool (the host agent's is root's)");
            return;
          }
          const cap = caps(sizeBytes(cfg.storage.budget));
          for (const f of yield* folders(cfg)) {
            const id = `pool-${f.name}`;
            const where = f.path || f.sub;
            const size = yield* bytes(where);
            const share = cap[PART_OF[f.name]];
            if (!(yield* util.exists(f.sub))) {
              c.add(
                id,
                false,
                `${where} (${gb(size)}) is not in the agents' pool yet, so the pool's cap does not hold it`,
                'agentctl apply --dry-run says what moving it takes, then agentctl apply',
                'warning',
              );
            } else if (f.path && !(yield* util.isMount(f.path))) {
              c.add(
                id,
                false,
                `${f.path} is not bound to its folder in the pool (${f.sub})` +
                  (f.units.length ? `, so ${f.units.join(', ')} do not start` : ''),
                'agentctl apply (it binds it); then journalctl -u agentlab-disks',
              );
            } else {
              const within = size <= share;
              c.add(
                id,
                within,
                `${where}: ${gb(size)} in the agents' pool, ${within ? 'within' : 'past'} its ${gb(share)} share of it`,
                'free some of it, or raise [storage] budget',
                'warning',
              );
            }
            if (f.path && (yield* lexists(beforePool(f))))
              c.add(
                `${id}-before`,
                false,
                `${beforePool(f)} (${gb(yield* bytes(beforePool(f)))}) is ${f.path} from before the pool, kept for you`,
                `once it works from the pool, and with the owner's OK: sudo rm -rf ${beforePool(f)}`,
                'warning',
              );
          }
        }),
    };
  }

  static layer: Layer.Layer<StoragePoolfoldersService, never, Util | StorageDisksService> = Layer.effect(
    StoragePoolfoldersService,
    Effect.gen(function* made() {
      return StoragePoolfoldersService.of(StoragePoolfoldersService.make(yield* Util, yield* StorageDisksService));
    }),
  );
}
