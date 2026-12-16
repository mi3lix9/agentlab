// Consistent copies of live SQLite databases for backups: VACUUM INTO from a read-only connection, waiting a while for a
// writer's lock before it gives up.
import { errorText } from '@agentlab/platform/utils/text';
import { Database } from 'bun:sqlite';
import { Context, Effect, Layer } from 'effect';
import { Failed } from '@/core/util.ts';

export interface BackupsSqlite {
  // a consistent copy of `src` at `dst` (which must not exist yet); fails when it can't be made within busyS. `opened`
  // runs once the connection has opened its files (the database, its WAL and shared memory), before anything is copied
  vacuumInto(
    src: string,
    dst: string,
    busyS: number,
    opened?: Effect.Effect<void, Failed>,
  ): Effect.Effect<void, Failed>;
}

export class BackupsSqliteService extends Context.Service<BackupsSqliteService, BackupsSqlite>()(
  'agentlab/backups/BackupsSqliteService',
) {
  static make(): BackupsSqlite {
    const failed = (error: unknown): Failed => new Failed(errorText(error));

    return {
      vacuumInto: (src, dst, busyS, opened = Effect.void) =>
        Effect.acquireUseRelease(
          Effect.try({ try: () => new Database(src, { readonly: true }), catch: failed }),
          (db) =>
            Effect.gen(function* copying() {
              yield* Effect.try({
                try: () => {
                  db.run(`PRAGMA busy_timeout = ${Math.round(busyS * 1000)}`);
                  db.query('SELECT count(*) FROM sqlite_schema').get();
                },
                catch: failed,
              });
              yield* opened;
              yield* Effect.try({
                try: () => {
                  db.run('VACUUM INTO ?', [dst]);
                },
                catch: failed,
              });
            }),
          (db) =>
            Effect.sync(() => {
              db.close();
            }),
        ),
    };
  }

  static layer: Layer.Layer<BackupsSqliteService> = Layer.sync(BackupsSqliteService, () => BackupsSqliteService.make());
}
