// A service's SQLite database on bun:sqlite: opened owner-only with WAL and foreign keys on, and brought up to date by
// its Drizzle migrations, each pending batch after a copy of the database as it was (VACUUM INTO) that is kept.
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { Effect } from 'effect';
import { edge } from '../io/edge.ts';
import { SqliteError } from '../io/errors.ts';

// A CHECK that column `name` holds one of `values` (a contract's enum).
export const oneOf = (name: string, values: readonly string[]): SQL =>
  sql.raw(`"${name}" in (${values.map((v) => `'${v.replaceAll("'", "''")}'`).join(', ')})`);

export interface Opened {
  sqlite: Database;
  existed: boolean; // the file was there before: a pending migration copies it first
}

// The database at `path` ('' or ':memory:': in memory, for tests), its folder 0700 and its file 0600.
export const openSqliteEffect = (path: string): Effect.Effect<Opened, SqliteError> =>
  Effect.try({
    try: () => {
      const memory = path === '' || path === ':memory:';
      if (!memory) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const existed = !memory && existsSync(path);
      const sqlite = new Database(memory ? ':memory:' : path, { create: true, strict: true });
      if (!memory) chmodSync(path, 0o600);
      sqlite.run('pragma journal_mode = wal');
      sqlite.run('pragma foreign_keys = on');
      sqlite.run('pragma busy_timeout = 5000');
      return { sqlite, existed };
    },
    catch: (cause) => new SqliteError({ op: 'open', path, cause }),
  });

export function openSqlite(path: string): Opened {
  return edge.sync(openSqliteEffect(path));
}

function applied(sqlite: Database): number {
  const table = sqlite.query("select name from sqlite_master where type = 'table' and name = '__drizzle_migrations'");
  if (!table.get()) return 0;
  const row = sqlite.query('select count(*) as n from __drizzle_migrations').get() as { n: number } | null;
  return row?.n ?? 0;
}

export interface Migrated {
  pending: boolean; // a migration ran
  copy: string; // the copy taken first, or ''
}

// Applies the migrations in `folder`, each once (Drizzle records them) in one transaction. When any is pending on a
// database that existed, a copy goes to <dir>/backups/<name>-<now>.db (0600) first.
export const migrateKeptEffect = (
  opened: Opened,
  path: string,
  folder: string,
  now = Date.now(),
): Effect.Effect<Migrated, SqliteError> =>
  Effect.try({
    try: () => {
      const { sqlite, existed } = opened;
      const pending = readMigrationFiles({ migrationsFolder: folder }).length > applied(sqlite);
      let copy = '';
      if (existed && pending) {
        const dir = join(dirname(path), 'backups');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        copy = join(dir, `${basename(path, extname(path))}-${now}.db`);
        sqlite.query('vacuum into ?').run(copy);
        chmodSync(copy, 0o600);
      }
      // a rebuilt table is dropped and made again: with foreign keys on, dropping it would delete the rows pointing at it
      sqlite.run('pragma foreign_keys = off');
      try {
        migrate(drizzle({ client: sqlite }), { migrationsFolder: folder });
      } finally {
        sqlite.run('pragma foreign_keys = on');
      }
      return { pending, copy };
    },
    catch: (cause) => new SqliteError({ op: 'migrate', path, cause }),
  });

export function migrateKept(opened: Opened, path: string, folder: string, now = Date.now()): Migrated {
  return edge.sync(migrateKeptEffect(opened, path, folder, now));
}
