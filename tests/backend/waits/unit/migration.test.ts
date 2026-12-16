// runs.db's waits: the states `sent` and `dropped` became the machine's `resumed` and `cancelled` in one migration, with
// a copy kept first and every wait counted before and after. Opening the database again changes nothing.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';

const NEW = '20261214200000_waits_machine';
let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'waits-migration-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const wait = (run: string, state: string, at: number) =>
  `insert into waits (t3_run_id, thread_id, stopped_ms, resets_ms, due_ms, state, updated_ms) values ('${run}', 't-${run}', 1, null, 2, '${state}', ${at})`;

// runs.db as the migrations before this one left it, with a wait in each old state
function olderDb(path: string): void {
  const old = join(dir, 'older-migrations');
  mkdirSync(old, { recursive: true });
  for (const folder of readdirSync(MIGRATIONS.accounts).filter((f) => f < NEW)) {
    cpSync(join(MIGRATIONS.accounts, folder), join(old, folder), { recursive: true });
  }
  openDatabase(path, old).close();
  const db = new Database(path);
  for (const [i, state] of ['waiting', 'sent', 'dropped', 'sent', 'waiting', 'dropped'].entries())
    db.run(wait(`r${i}`, state, 100 + i));
  db.close();
}

const read = (path: string, sql: string): unknown[][] => {
  const db = new Database(path, { readonly: true });
  try {
    return db.query(sql).values();
  } finally {
    db.close();
  }
};

test('waiting stays, sent is resumed and dropped is cancelled, none lost, with a copy first; again changes nothing', () => {
  const path = join(dir, 'runs.db');
  olderDb(path);
  const before = read(path, 'select t3_run_id, thread_id, due_ms, updated_ms from waits order by t3_run_id');
  openDatabase(path, MIGRATIONS.accounts, 1234).close();
  expect(read(path, 'select state, count(*) from waits group by state order by state')).toEqual([
    ['cancelled', 2],
    ['resumed', 2],
    ['waiting', 2],
  ]);
  expect(read(path, 'select t3_run_id, state from waits order by t3_run_id')).toEqual([
    ['r0', 'waiting'],
    ['r1', 'resumed'],
    ['r2', 'cancelled'],
    ['r3', 'resumed'],
    ['r4', 'waiting'],
    ['r5', 'cancelled'],
  ]);
  expect(read(path, 'select t3_run_id, thread_id, due_ms, updated_ms from waits order by t3_run_id')).toEqual(before);
  expect(
    read(join(dir, 'backups', 'runs-1234.db'), 'select state, count(*) from waits group by state order by state'),
  ).toEqual([
    ['dropped', 2],
    ['sent', 2],
    ['waiting', 2],
  ]);
  // the table keeps its indexes and now refuses the old names
  expect(
    read(
      path,
      "select name from sqlite_master where type = 'index' and tbl_name = 'waits' and name like 'waits_%' order by name",
    ),
  ).toEqual([['waits_due'], ['waits_thread']]);
  const db = new Database(path);
  expect(() => db.run(wait('r9', 'sent', 1))).toThrow();
  db.close();

  // opened again: no migration is pending, nothing is copied or changed; the SQL run again over the new states is a no-op too
  openDatabase(path, MIGRATIONS.accounts, 5678).close();
  expect(readdirSync(join(dir, 'backups'))).toEqual(['runs-1234.db']);
  const again = new Database(path);
  again.run(
    readFileSync(join(MIGRATIONS.accounts, NEW, 'migration.sql'), 'utf8').replaceAll('--> statement-breakpoint', ''),
  );
  again.close();
  expect(read(path, 'select t3_run_id, state from waits order by t3_run_id')).toEqual([
    ['r0', 'waiting'],
    ['r1', 'resumed'],
    ['r2', 'cancelled'],
    ['r3', 'resumed'],
    ['r4', 'waiting'],
    ['r5', 'cancelled'],
  ]);
});
