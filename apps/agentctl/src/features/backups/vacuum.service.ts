// One database in an agent's folder copied for a backup: reached through open folders, never a link or a file it leads
// to. It runs in a child of `agentctl backup run` (vacuum.cli.ts), so a file that hangs SQLite's open (a FIFO swapped in)
// costs only that process, which the parent kills on a timeout.
import { SafeFolder } from '@agentlab/platform/files/safe';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { readdirSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { Failed } from '@/core/util.ts';
import { BackupsSqliteService, type BackupsSqlite } from './sqlite.service.ts';
import { parent } from './utils/backup.ts';

export interface BackupsVacuum {
  // a consistent copy of the database `rel` below `base` at `dst` (which must not exist yet)
  copyAgentDb(base: string, rel: string, dst: string, busyS: number): Effect.Effect<void, Failed>;
}

export class BackupsVacuumService extends Context.Service<BackupsVacuumService, BackupsVacuum>()(
  'agentlab/backups/BackupsVacuumService',
) {
  static make(sqlite: BackupsSqlite): BackupsVacuum {
    // fails unless every file this process opened since `before` (fd numbers) is the database `name` in `folder` or
    // one of its own sidecars there: SQLite opens them by path, so a part swapped for a link would show here as another
    // file
    const onlyOwnFiles = (folder: SafeFolder, name: string, before: Set<string>): Effect.Effect<void, Failed> =>
      Effect.suspend(() => {
        const own = new Set<string>();
        for (const n of [name, `${name}-wal`, `${name}-shm`, `${name}-journal`]) {
          const st = folder.lstat(n);
          if (st?.isFile()) own.add(`${st.dev}:${st.ino}`);
        }
        for (const fd of readdirSync('/proc/self/fd')) {
          if (before.has(fd)) continue;
          let st;
          try {
            st = statSync(`/proc/self/fd/${fd}`);
          } catch {
            continue;
          }
          if (st.isFile() && !own.has(`${st.dev}:${st.ino}`))
            return Effect.fail(new Failed(`${name} opened a file outside its folder`));
        }
        return Effect.void;
      });

    return {
      copyAgentDb: (base, rel, dst, busyS) =>
        Effect.acquireUseRelease(
          Effect.try({ try: () => new SafeFolder(base, parent(rel)), catch: (e) => new Failed(errorText(e)) }),
          (folder) =>
            Effect.gen(function* copying() {
              const name = basename(rel);
              if (!folder.lstat(name)?.isFile()) return yield* new Failed('not a plain file');
              const before = new Set(readdirSync('/proc/self/fd'));
              yield* sqlite.vacuumInto(folder.path(name), dst, busyS, onlyOwnFiles(folder, name, before));
            }),
          (folder) =>
            Effect.sync(() => {
              folder.close();
            }),
        ),
    };
  }

  static layer: Layer.Layer<BackupsVacuumService, never, BackupsSqliteService> = Layer.effect(
    BackupsVacuumService,
    Effect.gen(function* made() {
      return BackupsVacuumService.of(BackupsVacuumService.make(yield* BackupsSqliteService));
    }),
  );
}
