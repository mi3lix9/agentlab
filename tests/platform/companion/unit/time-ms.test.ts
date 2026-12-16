// 0004_time_ms: every REAL seconds column of companion.db and config.db becomes integer ms in a column named for it, each
// row kept with its value x 1000, a copy kept first, and a second start changing nothing.
import { Database } from 'bun:sqlite';
import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { COLUMNS_STEP, POLLS_PULLS_STEP } from '#packages/platform/src/companion/columns.ts';
import { FOLD_STEP } from '#packages/platform/src/companion/fold.ts';
import { COMPANION_MIGRATIONS, CONFIG_MIGRATIONS } from '#packages/platform/src/companion/migrations.ts';
import { openCompanionDb } from '#packages/platform/src/companion/store.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'companion-time-ms-'));
  dirs.push(dir);
  return dir;
}

// A companion.db as 0003 left it (the live one), with a row of each table that holds a time.
function before(dir: string): string {
  const path = join(dir, 'companion.db');
  const client = new Database(path, { create: true });
  client.run('pragma foreign_keys = on');
  migrate(drizzle({ client }), COMPANION_MIGRATIONS.slice(0, 4));
  const meta = client.query('insert into meta (key, value, at) values (?, ?, ?)');
  for (const step of [FOLD_STEP, COLUMNS_STEP, POLLS_PULLS_STEP]) meta.run(step, '{}', 1796946489.446);
  client.run("insert into events (at, kind, title, ok) values (1796946489.446, 'x', 'one', 1)");
  client.run("insert into events (at, kind, title, ok) values (2.5, 'y', 'two', 1)");
  client.run(
    "insert into channels (app, state, detail, since, link, updated, features) values ('slack', 'connected', '', 10.25, '', 11.5, null)",
  );
  client.run("insert into store (key, value, updated) values ('k', '1', 7.125), ('n', '2', null)");
  client.run("insert into thread (id, task, at, updated, data, ts) values ('t|1', 't', 3.5, 4.5, '{}', '1')");
  client.run(
    "insert into polls (id, task, open, closes, updated, closed, data) values ('p1', 't', 0, 99.5, 5.5, 6.75, '{}')",
  );
  client.run(
    "insert into polls (id, task, open, closes, updated, closed, data) values ('p2', 't', 1, 100, null, null, '{}')",
  );
  client.run(
    "insert into tasks (id, created_ms, updated_ms, last_status_at, quiet_since, down_since) values ('t', 1, 2, 12.5, 0, null)",
  );
  client.close();
  return path;
}

const read = (path: string, sql: string): Record<string, unknown>[] => {
  const client = new Database(path, { readonly: true });
  try {
    return client.query(sql).all() as Record<string, unknown>[];
  } finally {
    client.close();
  }
};

test('companion.db: each time moves to its _ms column, the rows stay, a copy is kept, and a second start changes nothing', () => {
  const dir = folder();
  const path = before(dir);
  const { client } = openCompanionDb(path);
  client.close();
  expect(existsSync(join(dir, '.pre-ts', '0004_time_ms', 'companion.db'))).toBe(true);
  expect(read(path, 'select at_ms, typeof(at_ms) as kind from events order by id')).toEqual([
    { at_ms: 1_796_946_489_446, kind: 'integer' },
    { at_ms: 2500, kind: 'integer' },
  ]);
  expect(read(path, 'select key, updated_ms from store order by key')).toEqual([
    { key: 'k', updated_ms: 7125 },
    { key: 'n', updated_ms: null },
  ]);
  expect(read(path, "select at_ms from meta where key = 'v2-fold'")).toEqual([{ at_ms: 1_796_946_489_446 }]);
  expect(read(path, 'select at_ms, updated_ms from thread')).toEqual([{ at_ms: 3500, updated_ms: 4500 }]);
  expect(read(path, 'select id, closes_ms, updated_ms, closed_ms from polls order by id')).toEqual([
    { id: 'p1', closes_ms: 99_500, updated_ms: 5500, closed_ms: 6750 },
    { id: 'p2', closes_ms: 100_000, updated_ms: null, closed_ms: null },
  ]);
  expect(read(path, 'select last_status_ms, quiet_since_ms, down_since_ms from tasks')).toEqual([
    { last_status_ms: 12_500, quiet_since_ms: 0, down_since_ms: null },
  ]);
  const names = read(
    path,
    "select name from sqlite_master where type = 'index' and name in ('events_at', 'events_kind', 'thread_task') order by name",
  );
  expect(names).toEqual([{ name: 'events_at' }, { name: 'events_kind' }, { name: 'thread_task' }]);
  const again = openCompanionDb(path);
  again.client.close();
  expect(read(path, 'select count(*) as n from events')).toEqual([{ n: 2 }]);
  expect(read(path, 'select at_ms from events order by id')).toEqual([{ at_ms: 1_796_946_489_446 }, { at_ms: 2500 }]);
});

test("config.db: the hub's three tables move to updated_ms with their rows", () => {
  const dir = folder();
  const path = join(dir, 'config.db');
  const client = new Database(path, { create: true });
  migrate(drizzle({ client }), CONFIG_MIGRATIONS.slice(0, 1));
  client.run("insert into notice_prefs values ('approval', 'telegram', 1796946489.446, 'x')");
  client.run("insert into routing_rules values ('a1', 0, 1, '{}', '{}', '', 2.5, '')");
  client.run("insert into instructions values ('companion', 'Be brief.', 3.25, '')");
  migrate(drizzle({ client }), CONFIG_MIGRATIONS);
  client.close();
  expect(read(path, 'select updated_ms from notice_prefs')).toEqual([{ updated_ms: 1_796_946_489_446 }]);
  expect(read(path, 'select updated_ms from routing_rules')).toEqual([{ updated_ms: 2500 }]);
  expect(read(path, 'select updated_ms from instructions')).toEqual([{ updated_ms: 3250 }]);
});
