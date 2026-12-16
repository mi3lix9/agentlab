// The one database a process works with (hub.db, runs.db, channels.db, docket.db or companion.db, by its entry), opened
// and brought up to date the same way: Drizzle on bun:sqlite, its migrations from apps/backend/drizzle/<target>, after a
// kept copy of the database as it was (backups/<name>-<ms>.db beside it, 0600) whenever one is pending.
import { migrateKeptEffect, openSqliteEffect } from '@agentlab/platform/db';
import { edge } from '@agentlab/platform/io/edge';
import { SqliteError } from '@agentlab/platform/io/errors';
import type { Database as Sqlite } from 'bun:sqlite';
import { drizzle, type SQLiteBunDatabase } from 'drizzle-orm/bun-sqlite';
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';

export type Db = SQLiteBunDatabase & { $client: Sqlite };

// A database or a transaction of it.
export type Writer = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

const DRIZZLE = join(import.meta.dir, '..', '..', 'drizzle');

// Each target's migrations folder.
export const MIGRATIONS = {
  hub: join(DRIZZLE, 'hub'),
  accounts: join(DRIZZLE, 'accounts'),
  channels: join(DRIZZLE, 'channels'),
  docket: join(DRIZZLE, 'docket'),
} as const;

// What a database needs done around its migrations: `before` ran on the connection first (a trigger a migration may
// rebuild is dropped), `after` when they are applied (`pending`: one ran).
export interface Hooks {
  before?: (sqlite: Sqlite) => void;
  after?: (sqlite: Sqlite, pending: boolean) => void;
}

export interface Opened {
  db: Db;
  close: () => void;
}

export interface Orphan {
  table: string;
  rowid: number;
  parent: string; // the table its missing parent would be in
}

// The database, for the features' repositories.
export class Database extends Context.Service<Database, Db>()('agentlab/Database') {
  // The database at `path` ('' : in memory, for tests), migrated. `migrations`: tests start from older ones.
  static make(
    path: string,
    migrations: string,
    now = Date.now(),
    hooks: Hooks = {},
  ): Effect.Effect<Opened, SqliteError> {
    return Effect.gen(function* opening() {
      const opened = yield* openSqliteEffect(path);
      const hooked = (op: string, run: () => void): Effect.Effect<void, SqliteError> =>
        Effect.try({ try: run, catch: (cause) => new SqliteError({ op, path, cause }) });
      yield* hooked('before', () => hooks.before?.(opened.sqlite));
      const { pending } = yield* migrateKeptEffect(opened, path, migrations, now);
      const db = drizzle({ client: opened.sqlite });
      yield* hooked('after', () => hooks.after?.(opened.sqlite, pending));
      return {
        db,
        close: () => {
          opened.sqlite.close();
        },
      };
    });
  }

  // An open database, as it is.
  static layer(db: Db): Layer.Layer<Database> {
    return Layer.succeed(Database, db);
  }

  // The database at `path`, migrated, and closed when the layer's scope ends.
  static open(
    path: string,
    migrations: string,
    now = Date.now(),
    hooks: Hooks = {},
  ): Layer.Layer<Database, SqliteError> {
    return Layer.effect(
      Database,
      Effect.map(
        Effect.acquireRelease(Database.make(path, migrations, now, hooks), ({ close }) => Effect.sync(close)),
        ({ db }) => db,
      ),
    );
  }

  // Rows whose parent is missing (kept from before the foreign keys): reported at each start, never deleted.
  static orphans(db: Db): Effect.Effect<Orphan[], SqliteError> {
    return Effect.try({
      try: () => db.$client.query('pragma foreign_key_check').all() as Orphan[],
      catch: (cause) => new SqliteError({ op: 'foreign_key_check', path: '', cause }),
    });
  }
}

export const openDatabase = (path: string, migrations: string, now = Date.now(), hooks: Hooks = {}): Opened =>
  edge.sync(Database.make(path, migrations, now, hooks));

export const orphans = (db: Db): Orphan[] => edge.sync(Database.orphans(db));
