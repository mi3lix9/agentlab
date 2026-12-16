// The migrations that move a run's chats out of its facts into chats (run_id) and its times to ms, on a database as the
// last release left it: no run, chat or effect is lost, a chat several runs named is the newest run's, and a database
// that cannot be read back is left as it was.
import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateKept, openSqlite } from '@agentlab/platform/db';
import { MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';

const FIRST = '20261213000000_run_chats';
const tmp = mkdtempSync(join(tmpdir(), 'run-chats-'));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const before = join(tmp, 'before');
for (const name of readdirSync(MIGRATIONS.accounts).filter((n) => n < FIRST))
  cpSync(join(MIGRATIONS.accounts, name), join(before, name), { recursive: true });

const dispatch = JSON.stringify({ issue: { id: 'i1', identifier: 'ENG-1', board: { id: 'b1' } } });

// a database as the last release left it: four runs of one issue (two of them in one chat), one before chats were kept
function seed(path: string): Database {
  openDatabase(path, before).close();
  const db = new Database(path, { strict: true });
  const run = db.query('insert into runs (run_id, dispatch, saved, facts, updated_ms) values (?, ?, ?, ?, ?)');
  const saved = JSON.stringify({ stage: 'stopped', context: {} });
  run.run(
    'a',
    dispatch,
    saved,
    JSON.stringify({ thread: 't1', planThread: 't1', reviewThread: '', note: 'first', active: 1796900000.5 }),
    1000,
  );
  run.run(
    'b',
    dispatch,
    saved,
    JSON.stringify({
      thread: 't1',
      planThread: 't1',
      reviewThread: 't9',
      heldAt: 1796900001,
      limitLooked: 1796900002.25,
    }),
    2000,
  );
  run.run('c', dispatch, saved, JSON.stringify({ thread: '', planThread: 't2', haltReadAt: 1796900003 }), 3000); // queued again
  run.run(
    'd',
    dispatch,
    saved,
    JSON.stringify({ thread: 't3', planThread: '', reviewThread: 't4', held: 5, send: { key: 'k', at: 2 } }),
    4000,
  );
  run.run('e', dispatch, saved, JSON.stringify({ project: 'app', seq: 3 }), 5000); // saved long ago: no chats at all
  // an older run still going in a chat a newer one that is over (saved when its stop was confirmed) names too
  run.run('g', dispatch, JSON.stringify({ stage: 'working', context: {} }), JSON.stringify({ thread: 't7' }), 100);
  run.run('h', dispatch, JSON.stringify({ stage: 'stopping', context: {} }), JSON.stringify({ thread: 't7' }), 9000);
  db.run(
    "insert into effects (run_id, key, lane, effect, state, due_ms, at_ms) values ('a', 'k1', 't3', '{}', 'done', 0, 500), ('c', 'k2', 'link', '{}', 'pending', 0, 2500)",
  );
  db.run("insert into chats (thread_id, purpose, request_id, created_ms) values ('bridged', 'bridge', 'leafy/1', 7)");
  return db;
}

test('every run keeps its chats, in chats, and its times as ms', () => {
  const path = join(tmp, 'runs.db');
  const old = seed(path);
  const rows = (name: string) => (old.query(`select count(*) as n from ${name}`).get() as { n: number }).n;
  const counts = { runs: rows('runs'), effects: rows('effects') };
  old.close();

  openDatabase(path, MIGRATIONS.accounts, 5_000).close();
  const now = new Database(path, { readonly: true, strict: true });
  expect((now.query('select count(*) as n from runs').get() as { n: number }).n).toBe(counts.runs);
  expect((now.query('select count(*) as n from effects').get() as { n: number }).n).toBe(counts.effects);
  expect(now.query('select thread_id, purpose, run_id, created_ms from chats order by thread_id').all()).toEqual([
    { thread_id: 'bridged', purpose: 'bridge', run_id: null, created_ms: 7 },
    { thread_id: 't1', purpose: 'work', run_id: 'b', created_ms: 500 }, // the newest run that names it; made with the first
    { thread_id: 't2', purpose: 'plan', run_id: 'c', created_ms: 2500 }, // only its plan is there
    { thread_id: 't3', purpose: 'work', run_id: 'd', created_ms: 4000 }, // no effect: as of its last save
    { thread_id: 't4', purpose: 'review', run_id: 'd', created_ms: 4000 },
    { thread_id: 't7', purpose: 'work', run_id: 'g', created_ms: 100 }, // the run that has not ended keeps it
    { thread_id: 't9', purpose: 'review', run_id: 'b', created_ms: 2000 },
  ]);
  const facts = (id: string): unknown =>
    JSON.parse((now.query('select facts from runs where run_id = ?').get(id) as { facts: string }).facts);
  expect(facts('a')).toEqual({ note: 'first', activeMs: 1796900000500 });
  expect(facts('b')).toEqual({ heldMs: 1796900001000, limitLookedMs: 1796900002250 });
  expect(facts('c')).toEqual({ haltReadMs: 1796900003000 });
  expect(facts('d')).toEqual({ held: 5000, send: { key: 'k', at: 2000 } });
  expect(facts('e')).toEqual({ project: 'app', seq: 3 });
  expect(now.query('select count(*) as n from pragma_table_info(?) where name = ?').get('runs', 'thread')).toEqual({
    n: 0,
  });
  expect(now.query('pragma foreign_key_check').all()).toEqual([]);
  now.close();

  // started again, nothing changes
  const first = new Database(path, { readonly: true, strict: true });
  const same = JSON.stringify([
    first.query('select * from chats order by thread_id').all(),
    first.query('select * from runs order by run_id').all(),
  ]);
  first.close();
  openDatabase(path, MIGRATIONS.accounts, 6_000).close();
  const again = new Database(path, { readonly: true, strict: true });
  expect(
    JSON.stringify([
      again.query('select * from chats order by thread_id').all(),
      again.query('select * from runs order by run_id').all(),
    ]),
  ).toBe(same);
  again.close();
});

test('a copy of the database as it was is kept before the migrations run', () => {
  const path = join(tmp, 'kept', 'runs.db');
  seed(path).close();
  openDatabase(path, MIGRATIONS.accounts, 8_000).close();
  const copy = new Database(join(tmp, 'kept', 'backups', 'runs-8000.db'), { readonly: true, strict: true });
  expect(copy.query('select count(*) as n from runs').get()).toEqual({ n: 7 });
  expect(copy.query("select json_extract(facts, '$.thread') as thread from runs where run_id = 'a'").get()).toEqual({
    thread: 't1',
  });
  copy.close();
});

test('a database whose chats cannot be read back is left as it was', () => {
  const path = join(tmp, 'refused', 'runs.db');
  const old = seed(path);
  old.run("insert into chats (thread_id, purpose, created_ms) values ('t3', 'bridge', 1)"); // a bridge chat is a run's too
  old.close();

  const opened = openSqlite(path);
  expect(() => migrateKept(opened, path, MIGRATIONS.accounts, 9_000)).toThrow();
  opened.sqlite.close();
  const now = new Database(path, { readonly: true, strict: true });
  expect(now.query("select json_extract(facts, '$.thread') as thread from runs where run_id = 'd'").get()).toEqual({
    thread: 't3',
  });
  expect(now.query('select count(*) as n from pragma_table_info(?) where name = ?').get('chats', 'run_id')).toEqual({
    n: 0,
  });
  now.close();
});
