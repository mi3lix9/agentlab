// 0006_drop_channels: the channels table (a copy of what the channels service keeps) goes, every other table keeps all
// its rows, a copy is kept first, and a second start changes nothing.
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

const TABLES = ['events', 'store', 'tasks', 'meta'];

const read = (path: string, sql: string): Record<string, unknown>[] => {
  const client = new Database(path, { readonly: true });
  try {
    return client.query(sql).all() as Record<string, unknown>[];
  } finally {
    client.close();
  }
};

const counts = (path: string): Record<string, unknown> =>
  Object.fromEntries(TABLES.map((t) => [t, read(path, `select count(*) as n from ${t}`)[0]?.['n']] as const));

test('the channels table is dropped with every other table kept, a copy of it is kept, and a second start changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'companion-drop-channels-'));
  dirs.push(dir);
  const path = join(dir, 'companion.db');
  const client = new Database(path, { create: true });
  client.run('pragma foreign_keys = on');
  migrate(
    drizzle({ client }),
    COMPANION_MIGRATIONS.slice(
      0,
      COMPANION_MIGRATIONS.findIndex((m) => m.name === '0006_drop_channels'),
    ),
  );
  const meta = client.query('insert into meta (key, value, at_ms) values (?, ?, ?)');
  for (const step of [FOLD_STEP, COLUMNS_STEP, POLLS_PULLS_STEP]) meta.run(step, '{}', 1000);
  client.run("insert into events (at_ms, kind, title, ok) values (1000, 'x', 'one', 1), (2000, 'y', 'two', 1)");
  client.run(
    "insert into channels (app, state, detail, since_ms, link, updated_ms, features) values ('slack', 'live', '', 10250, '', 11500, '[]')",
  );
  client.run("insert into store (key, value, updated_ms) values ('k', '1', 7125)");
  client.run("insert into tasks (id, created_ms, updated_ms) values ('t', 1, 2)");
  client.close();
  const before = counts(path);
  expect(before).toEqual({ events: 2, store: 1, tasks: 1, meta: 3 });

  openCompanionDb(path).client.close();
  expect(read(path, "select name from sqlite_master where name = 'channels'")).toEqual([]);
  const after = { ...before, meta: Number(before['meta']) + 1 }; // the times step's row is the only one added
  expect(counts(path)).toEqual(after);
  const kept = join(dir, '.pre-ts', '0006_drop_channels', 'companion.db');
  expect(existsSync(kept)).toBe(true);
  expect(read(kept, 'select app, state from channels')).toEqual([{ app: 'slack', state: 'live' }]);

  openCompanionDb(path).client.close();
  expect(counts(path)).toEqual(after);
  expect(read(path, 'select count(*) as n from __drizzle_migrations')).toEqual([{ n: COMPANION_MIGRATIONS.length }]);
});
