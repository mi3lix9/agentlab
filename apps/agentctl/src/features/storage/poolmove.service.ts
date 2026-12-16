// `agentctl storage into-pool <name>`: the move of a folder that holds files into the agents' pool, run as its own job
// (jobUnit). What the move is, and the folders, are described in utils/poolfolders.ts.
import { gb } from '@agentlab/core/storage';
import { errorText } from '@agentlab/platform/utils/text';
import { Cause, Context, Effect, Layer } from 'effect';
import { mkdirSync, readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { Failed, Plan, Util, type UtilApi } from '@/core/util.ts';
import { hostagent } from '@/features/host-agent/index.ts';
import { StorageDisksService, type StorageDisks } from './disks.service.ts';
import { StorageEventsService, type StorageEvents } from './events.service.ts';
import { StoragePoolfoldersService, type StoragePoolfolders } from './poolfolders.service.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { NOCOW } from './utils/disks.ts';
import { beforePool, COPY, COPY_FOR_S, tallyOf, type PoolFolder } from './utils/poolfolders.ts';

export interface StoragePoolmove {
  // the move, run as jobUnit(name)
  job(cfg: Cluster, name: string): Effect.Effect<void, Fails>;
  // f's key files under `root`, relative to it
  keyFiles(f: PoolFolder, root: string): Effect.Effect<string[]>;
  // why the copy at `to` is not the folder at `from`, or '': rsync finds nothing left to change (contents, owners,
  // modes, links, xattrs), the entries and bytes add up, and every key file is the same byte for byte
  copyDiffers(f: PoolFolder, from: string, to: string): Effect.Effect<string, Fails>;
}

export class StoragePoolmoveService extends Context.Service<StoragePoolmoveService, StoragePoolmove>()(
  'agentlab/storage/StoragePoolmoveService',
) {
  static make(util: UtilApi, disks: StorageDisks, pools: StoragePoolfolders, events: StorageEvents): StoragePoolmove {
    const asked = (cmd: string[], timeout?: number): Effect.Effect<[number, string], Fails> =>
      util.run(cmd, { check: false, ...(timeout === undefined ? {} : { timeout }) });

    // busy databases (T3's) uncompressed and written in place in the copy, as in an agent's folder
    const nocow = (f: PoolFolder, staged: string): Effect.Effect<void, Fails> =>
      Effect.gen(function* flagging() {
        for (const rel of NOCOW) {
          if (!(yield* util.isDir(`${f.path}/${rel}`))) continue;
          yield* Effect.sync(() => {
            mkdirSync(`${staged}/${rel}`, { recursive: true, mode: 0o700 });
          });
          yield* asked(['chattr', '+C', `${staged}/${rel}`]);
        }
      });

    // entries (all kinds) and bytes (regular files') below `dir`, on its filesystem
    const tally = (dir: string): Effect.Effect<{ entries: number; bytes: number }, Fails> =>
      Effect.map(asked(['find', dir, '-xdev', '-printf', '%y %s\\n'], COPY_FOR_S), ([, out]) => tallyOf(out));

    const keyFiles = (f: PoolFolder, root: string): Effect.Effect<string[]> =>
      Effect.gen(function* keying() {
        const found: string[] = [];
        for (const rel of f.keys) {
          if (yield* util.isDir(`${root}/${rel}`))
            found.push(...(yield* Effect.sync(() => readdirSync(`${root}/${rel}`))).map((n) => `${rel}/${n}`));
          else if (yield* util.isFile(`${root}/${rel}`)) found.push(rel);
        }
        return found;
      });

    const copyDiffers = (f: PoolFolder, from: string, to: string): Effect.Effect<string, Fails> =>
      Effect.gen(function* comparing() {
        const [rc, out] = yield* asked([...COPY, '--dry-run', '--itemize-changes', `${from}/`, `${to}/`], COPY_FOR_S);
        if (rc) return `rsync could not compare them (exit ${rc}): ${out.slice(-300)}`;
        if (out.trim()) return `rsync still finds changes: ${out.trim().split('\n').slice(0, 3).join('; ')}`;
        const [a, b] = [yield* tally(from), yield* tally(to)];
        if (a.entries !== b.entries || a.bytes !== b.bytes)
          return `${a.entries} entries of ${a.bytes} bytes in the folder, ${b.entries} of ${b.bytes} in the copy`;
        const changed: string[] = [];
        for (const rel of yield* keyFiles(f, from)) {
          if ((yield* asked(['cmp', '-s', `${from}/${rel}`, `${to}/${rel}`]))[0] !== 0) changed.push(rel);
        }
        return changed.length ? `${changed.join(', ')} differ` : '';
      });

    // the folder set aside and the copy bound in its place, each step undone should a later one fail
    const swap = (f: PoolFolder, staged: string): Effect.Effect<void, Fails> => {
      const undo: string[][] = [];
      return Effect.gen(function* swapping() {
        yield* util.run(['mv', '-T', f.path, beforePool(f)]);
        undo.unshift(['mv', '-T', beforePool(f), f.path]);
        yield* util.run(['mv', '-T', staged, f.sub]);
        undo.unshift(['mv', '-T', f.sub, staged]);
        yield* Effect.sync(() => {
          mkdirSync(f.path, { mode: 0o700 });
        });
        undo.unshift(['rmdir', f.path]);
        yield* util.run(['mount', '--bind', f.sub, f.path]);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* undoing() {
            for (const cmd of undo) yield* asked(cmd);
            return yield* Effect.failCause(cause);
          }),
        ),
      );
    };

    const job = (cfg: Cluster, name: string): Effect.Effect<void, Fails> =>
      Effect.gen(function* moving() {
        yield* util.needRoot(`agentctl storage into-pool ${name}`);
        const movable = (yield* pools.folders(cfg)).filter((x) => x.path);
        const f = movable.find((x) => x.name === name);
        if (!f)
          return yield* new Failed(
            `no folder ${name} to move into the pool (${movable.map((x) => x.name).join(', ')})`,
          );
        const off = yield* pools.notInPool(cfg);
        if (off) return yield* new Failed(`${f.path} stays outside the agents' pool: ${off}`);
        const inPool = yield* util.exists(f.sub);
        if (inPool || !(yield* pools.hasFiles(f.path))) {
          yield* util.say(`nothing to move: ${inPool ? `${f.path} is in the pool (${f.sub})` : `${f.path} is empty`}`);
          return;
        }
        const size = yield* pools.bytes(f.path);
        const why = yield* pools.refused(cfg, f, size);
        if (why) {
          yield* events.event(cfg, `${f.path} stays outside the agents' pool`, why, false);
          return yield* new Failed(`${f.path} stays outside the agents' pool: ${why}`);
        }
        const staged = `${f.sub}.new`; // the copy, until it checks out
        yield* util.say(`moving ${f.path} (${gb(size)}) into the agents' pool`);
        const stopped: string[] = [];
        let containers: string[] = [];
        const moved = Effect.gen(function* copying() {
          if (!(yield* util.exists(staged))) {
            yield* Effect.sync(() => {
              mkdirSync(dirname(staged), { recursive: true, mode: 0o700 });
            });
            yield* util.run(['btrfs', 'subvolume', 'create', staged]);
          }
          yield* nocow(f, staged);
          // the bulk while it runs, so what writes in it is stopped only for what changed since
          yield* asked([...COPY, `${f.path}/`, `${staged}/`], COPY_FOR_S);
          const running: string[] = [];
          for (const unit of f.stop) {
            if ((yield* asked(['systemctl', 'is-active', '-q', unit]))[0] === 0) running.push(unit);
          }
          for (const unit of running) {
            yield* util.say(`stopping ${unit} for the last changes`);
            yield* util.run(['systemctl', 'stop', unit]);
            stopped.push(unit);
          }
          if (f.containers) {
            containers = yield* disks.holders(f.path);
            if (containers.length) {
              yield* util.say(`stopping the containers that use it for the last changes (${containers.join(', ')})`);
              yield* util.run(['docker', 'stop', ...containers]);
            }
          }
          yield* util.run([...COPY, `${f.path}/`, `${staged}/`], { timeout: COPY_FOR_S });
          const mismatch = yield* copyDiffers(f, f.path, staged);
          if (mismatch) return yield* new Failed(`the copy does not match the folder: ${mismatch}`);
          yield* swap(f, staged);
          yield* pools.dropIns(f, new Plan(false, util));
          yield* util.say(`${f.path} is in the agents' pool; the folder from before is ${beforePool(f)}`);
          yield* events.event(
            cfg,
            `${f.path} moved into the agents' pool`,
            `${gb(size)}; ${beforePool(f)} is kept until you remove it`,
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* failing() {
              const said = errorText(Cause.squash(cause));
              yield* events.event(
                cfg,
                `${f.path} could not move into the agents' pool`,
                `${said.slice(-300)}; it stays where it was`,
                false,
              );
              return yield* Effect.failCause(cause);
            }),
          ),
        );
        const done = yield* Effect.exit(moved);
        // the containers find their folder at the same path, now in the pool; the host agent restarts even when nothing
        // stopped it: the apply that started this left that to it
        if (containers.length) {
          const [rc, out] = yield* asked(['docker', 'start', ...containers]);
          if (rc)
            yield* util.warn(
              `the containers did not start again: ${out.slice(-300)}; run docker start ${containers.join(' ')}`,
            );
        }
        const again = f.name === 'host-agent' && !stopped.length ? [hostagent.UNIT] : stopped;
        for (const unit of again) {
          const [rc, out] = yield* asked(['systemctl', stopped.includes(unit) ? 'start' : 'restart', unit]);
          if (rc) yield* util.warn(`${unit} did not start again: ${out.slice(-300)}; run systemctl start ${unit}`);
        }
        yield* done;
      });

    return { job, keyFiles, copyDiffers };
  }

  static layer: Layer.Layer<
    StoragePoolmoveService,
    never,
    Util | StorageDisksService | StoragePoolfoldersService | StorageEventsService
  > = Layer.effect(
    StoragePoolmoveService,
    Effect.gen(function* made() {
      return StoragePoolmoveService.of(
        StoragePoolmoveService.make(
          yield* Util,
          yield* StorageDisksService,
          yield* StoragePoolfoldersService,
          yield* StorageEventsService,
        ),
      );
    }),
  );
}
