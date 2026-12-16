// The migrations after v2: a run's stage is read from its snapshot, effect, hand-over and mention times are ms, and a
// watch's child rows follow their watch, on a database as the last release left it.
import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';

const FIRST = '20261208200056_runs_derived';
const tmp = mkdtempSync(join(tmpdir(), 'runs-derived-'));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const before = join(tmp, 'before');
for (const name of readdirSync(MIGRATIONS.accounts).filter((n) => n < FIRST))
  cpSync(join(MIGRATIONS.accounts, name), join(before, name), { recursive: true });

test('every person keeps their runs, effects, hand-overs, mentions and watches', () => {
  const path = join(tmp, 'runs.db');
  openDatabase(path, before).close();
  const old = new Database(path, { strict: true });
  const dispatch = JSON.stringify({ issue: { id: 'i1', identifier: 'ENG-1', board: { id: 'b1' } } });
  const run = old.query(
    "insert into runs (run_id, dispatch, saved, facts, stage, resume_to, stop_cause, stop_by, updated_ms) values (?, ?, ?, ?, ?, '', '', '', 10)",
  );
  run.run(
    'r1',
    dispatch,
    JSON.stringify({ stage: 'working', context: {} }),
    JSON.stringify({ thread: 't1' }),
    'working',
  );
  run.run('r2', dispatch, '{}', '{}', 'stopped'); // a snapshot that never said its stage
  old.run(
    "insert into effects (run_id, key, lane, effect, state, due, at) values ('r1', 'k1', 't3', '{}', 'pending', 12.5, 10.25)",
  );
  old.run(
    "insert into handovers (id, run_id, kind, repo, number, state, created, taken, answered) values ('h1', 'r1', 'review', 'o/r', 1, 'done', 1.5, 2, 3)",
  );
  old.run(
    "insert into mentions (mention_id, issue, root, companion, thread, state, at) values ('m1', 'i1', 'c1', '', '', 'answered', 5)",
  );
  old.run(
    "insert into watches (id, repo, number, by, state, context, created, updated) values ('w1', 'o/r', 1, 'me', 'watching', '{}', 1, 1)",
  );
  const check = old.query(
    "insert into watch_checks (id, watch_id, thread, `from`, at, state) values (?, ?, 't', 1, 2, 'done')",
  );
  check.run('w1/1', 'w1');
  check.run('gone/1', 'gone'); // its watch is gone
  old.close();

  const { db, close } = openDatabase(path, MIGRATIONS.accounts, 5_000);
  close();
  const now = new Database(path, { readonly: true, strict: true });
  expect(now.query('select run_id, stage, issue_id, board, identifier from runs order by run_id').all()).toEqual([
    { run_id: 'r1', stage: 'working', issue_id: 'i1', board: 'b1', identifier: 'ENG-1' },
    { run_id: 'r2', stage: 'stopped', issue_id: 'i1', board: 'b1', identifier: 'ENG-1' },
  ]);
  // its chat is bound in chats now, not kept in its facts
  expect(now.query('select thread_id, purpose, run_id from chats').all()).toEqual([
    { thread_id: 't1', purpose: 'work', run_id: 'r1' },
  ]);
  expect(now.query('select facts from runs where run_id = ?').get('r1')).toEqual({ facts: '{}' });
  expect(now.query('select due_ms, at_ms from effects').all()).toEqual([{ due_ms: 12_500, at_ms: 10_250 }]);
  expect(now.query('select created_ms, taken_ms, answered_ms from handovers').all()).toEqual([
    { created_ms: 1500, taken_ms: 2000, answered_ms: 3000 },
  ]);
  expect(now.query('select at_ms from mentions').all()).toEqual([{ at_ms: 5000 }]);
  expect(now.query('select id from watch_checks').all()).toEqual([{ id: 'w1/1' }]);
  now.close();
  expect(db).toBeDefined();
});
