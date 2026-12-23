// The backup sets on disk: how big each is, the ones that are too old or over the cap removed, and the list.
import { du } from '@agentlab/platform/storage/measure';
import { Context, Effect, Layer } from 'effect';
import { chmodSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import {
  AGE_SUFFIX,
  backupsCap,
  expired,
  listLine,
  overCap,
  root,
  SET,
  setName,
  WORK,
  type Backup,
  type Capped,
} from './utils/backup.ts';

export interface BackupsSets {
  // [set name (its date, and .tar.age when encrypted), bytes on disk] of every set, oldest first
  setSizes(cfg: Cluster): Effect.Effect<[string, number][]>;
  // the backups folder kept under its cap (its share of [storage] budget): the oldest sets go first until the whole
  // folder fits (anything else in it counts, but only sets are removed), and the newest always stays
  capBackups(cfg: Cluster, cap?: number): Effect.Effect<Capped>;
  // the sets older than [backups] keep_days removed
  prune(cfg: Cluster, today?: Date): Effect.Effect<string[]>;
  // `agentctl backup list`: each day's set, said and returned
  listing(cfg: Cluster): Effect.Effect<Backup[]>;
  // every set root's alone: its folder 0700 (an older night's too), and in `date`'s (a folder, or an encrypted file, 0600)
  // all through 0700 folders and 0600 files, whatever the copies came with; links are left alone
  secure(cfg: Cluster, date: string): Effect.Effect<void>;
}

export class BackupsSetsService extends Context.Service<BackupsSetsService, BackupsSets>()(
  'agentlab/backups/BackupsSetsService',
) {
  static make(util: UtilApi): BackupsSets {
    const names = (folder: string): Effect.Effect<string[]> =>
      Effect.flatMap(util.isDir(folder), (is) => Effect.sync(() => (is ? readdirSync(folder).sort() : [])));

    const folderBytes = (dir: string): number => {
      let total = 0;
      for (const name of readdirSync(dir)) {
        const st = statSync(join(dir, name));
        total += st.isDirectory() ? folderBytes(join(dir, name)) : st.size;
      }
      return total;
    };

    const tighten = (path: string): Effect.Effect<void> =>
      Effect.gen(function* tightening() {
        const st = yield* Effect.sync(() => lstatSync(path));
        if (st.isDirectory()) {
          yield* Effect.sync(() => {
            chmodSync(path, 0o700);
          });
          for (const name of yield* Effect.sync(() => readdirSync(path))) yield* tighten(join(path, name));
        } else if (st.isFile()) {
          yield* Effect.sync(() => {
            chmodSync(path, 0o600);
          });
        }
      });

    const setSizes = (cfg: Cluster): Effect.Effect<[string, number][]> =>
      Effect.gen(function* sizing() {
        const folder = root(cfg);
        const sets = (yield* names(folder)).filter((n) => SET.test(n));
        return yield* Effect.sync(() => sets.map((n): [string, number] => [n, du(join(folder, n))]));
      });

    return {
      setSizes,
      capBackups: (cfg, cap = backupsCap(cfg)) =>
        Effect.gen(function* capping() {
          const folder = root(cfg);
          const sets = yield* setSizes(cfg);
          const total = yield* Effect.sync(() => du(folder));
          const capped = overCap(sets, total, cap);
          for (const [date] of capped.gone) {
            yield* Effect.sync(() => {
              rmSync(join(folder, date), { recursive: true, force: true });
            });
          }
          return capped;
        }),
      prune: (cfg, today = new Date()) =>
        Effect.gen(function* pruning() {
          const folder = root(cfg);
          const gone = expired(yield* names(folder), cfg.backups.keep_days, today);
          for (const name of gone) {
            yield* Effect.sync(() => {
              rmSync(join(folder, name), { recursive: true, force: true });
            });
          }
          return gone;
        }),
      listing: (cfg) =>
        Effect.gen(function* listing() {
          const folder = root(cfg);
          const rows: Backup[] = [];
          for (const name of yield* names(folder)) {
            const dir = join(folder, name);
            if (name === WORK) continue; // a run's plaintext, gone when it ends
            if (yield* util.isFile(dir)) {
              // an encrypted set: not opened, so its agents are not listed
              if (!name.endsWith(AGE_SUFFIX) || !SET.test(name)) continue;
              const bytes = yield* util.fileSize(dir);
              const row = { date: name.slice(0, -AGE_SUFFIX.length), bytes, agents: [], encrypted: true };
              rows.push(row);
              yield* util.say(listLine(row));
              continue;
            }
            const bytes = yield* Effect.sync(() => folderBytes(dir));
            const agents = yield* names(`${dir}/agents`);
            const row = { date: name, bytes, agents, encrypted: false };
            rows.push(row);
            yield* util.say(listLine(row));
          }
          return rows;
        }),
      secure: (cfg, date) =>
        Effect.gen(function* securing() {
          const folder = root(cfg);
          for (const name of (yield* names(folder)).filter((n) => SET.test(n))) {
            yield* Effect.sync(() => {
              if (lstatSync(join(folder, name)).isDirectory()) chmodSync(join(folder, name), 0o700);
            });
          }
          // `date`'s own: its folder, its encrypted file, or the folder an encrypted set is being built in
          for (const path of [setName(date, false), setName(date, true), `${WORK}/${date}`]) {
            if (yield* util.exists(join(folder, path))) yield* tighten(join(folder, path));
          }
        }),
    };
  }

  static layer: Layer.Layer<BackupsSetsService, never, Util> = Layer.effect(
    BackupsSetsService,
    Effect.gen(function* made() {
      return BackupsSetsService.of(BackupsSetsService.make(yield* Util));
    }),
  );
}
