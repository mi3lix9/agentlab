// A database at its current schema, for the tests that open one per test: the migrations run once per process for each
// folder, and every test after that starts from a copy of that result.
import { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { openDatabase, type Opened } from '#backend/src/core/database.ts';

const schemas = new Map<string, Uint8Array>();

function schemaOf(folder: string): Uint8Array {
  let bytes = schemas.get(folder);
  if (!bytes) {
    const fresh = openDatabase('', folder);
    bytes = fresh.db.$client.serialize();
    fresh.close();
    schemas.set(folder, bytes);
  }
  return bytes;
}

// What `openDatabase(path, folder)` gives for a new database ('' : in memory), without migrating it again.
export function openMigrated(path: string, folder: string): Opened {
  const schema = schemaOf(folder);
  if (path === '' || path === ':memory:') {
    const sqlite = Database.deserialize(schema, { strict: true });
    sqlite.run('pragma foreign_keys = on');
    return {
      db: drizzle({ client: sqlite }),
      close: () => {
        sqlite.close();
      },
    };
  }
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, schema, { mode: 0o600 });
  return openDatabase(path, folder);
}
