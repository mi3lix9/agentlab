// Tests only: a database as another program leaves it: a Python companion's companion.db (its store rows, read as
// they are).
import { Database } from 'bun:sqlite';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The store rows of a Python companion's companion.db, parsed; read from a copy, as opening a WAL database leaves its
// -shm and -wal files beside it.
export function pythonStoreRows(path: string): Record<string, unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'companion-rows-'));
  cpSync(path, join(dir, 'companion.db'));
  const db = new Database(join(dir, 'companion.db'), { readonly: true });
  try {
    const rows = db.query('select key, value from store').all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value) as unknown]));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
