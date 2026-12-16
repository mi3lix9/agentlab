// 0008_vacation_safe: ledger items gain the safe column (NULL on every item already there), no row is lost, a copy is
// kept first, and a second start changes nothing.
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { COLUMNS_STEP, POLLS_PULLS_STEP } from '#packages/platform/src/companion/columns.ts';
import { FOLD_STEP } from '#packages/platform/src/companion/fold.ts';
import { COMPANION_MIGRATIONS } from '#packages/platform/src/companion/migrations.ts';
import { openCompanionDb } from '#packages/platform/src/companion/store.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const read = (path: string, sql: string): Record<string, unknown>[] => {
  const client = new Database(path, { readonly: true });
  try {
    return client.query(sql).all() as Record<string, unknown>[];
  } finally {
    client.close();
  }
};

const HAS_SAFE = "select count(*) as n from pragma_table_info('ledger_items') where name = 'safe'";

test('ledger items gain a NULL safe with every row kept, a copy is kept, and a second start changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-vacation-safe-'));
  dirs.push(dir);
  const path = join(dir, 'companion.db');
  const client = new Database(path, { create: true });
  client.run('pragma foreign_keys = on');
  migrate(
    drizzle({ client }),
    COMPANION_MIGRATIONS.slice(
      0,
      COMPANION_MIGRATIONS.findIndex((m) => m.name === '0008_vacation_safe'),
    ),
  );
  const meta = client.query('insert into meta (key, value, at_ms) values (?, ?, ?)');
  for (const step of [FOLD_STEP, COLUMNS_STEP, POLLS_PULLS_STEP]) meta.run(step, '{}', 1000);
  client.run("insert into tasks (id, created_ms, updated_ms) values ('t', 1, 2)");
  client.run(
    "insert into ledger_items (id, task_id, seq, kind, state, at_ms, updated_ms, data) values ('a', 't', 1, 'message', 'sent', 1, 2, '{}'), ('b', 't', 2, 'message', 'sent', 3, 4, '{}')",
  );
  client.close();
  expect(read(path, HAS_SAFE)).toEqual([{ n: 0 }]);

  openCompanionDb(path).client.close();
  expect(read(path, HAS_SAFE)).toEqual([{ n: 1 }]);
  expect(read(path, 'select seq, safe from ledger_items order by seq')).toEqual([
    { seq: 1, safe: null },
    { seq: 2, safe: null },
  ]);
  const kept = join(dir, '.pre-ts', '0008_vacation_safe', 'companion.db');
  expect(existsSync(kept)).toBe(true);
  expect(read(kept, 'select count(*) as n from ledger_items')).toEqual([{ n: 2 }]);

  const marked = new Database(path);
  marked.run('update ledger_items set safe = 1 where seq = 1');
  marked.close();
  openCompanionDb(path).client.close();
  expect(read(path, 'select seq, safe from ledger_items order by seq')).toEqual([
    { seq: 1, safe: 1 },
    { seq: 2, safe: null },
  ]);
  expect(read(path, 'select count(*) as n from __drizzle_migrations')).toEqual([{ n: COMPANION_MIGRATIONS.length }]);
});
