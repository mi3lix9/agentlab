// The migration that lets a run's dispatch go of the issue's content, on a database as the last release left it: every
// run and its ids stay, the runs that read the content later (in flight, or with a chat whose branch is not kept, or
// without an id Docket could be asked for) keep it, and a second start changes nothing.
import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { cpSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, openDatabase } from '#backend/src/core/database.ts';

const THIS = '20261213200000_runs_dispatch_ids';
const tmp = mkdtempSync(join(tmpdir(), 'runs-dispatch-ids-'));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const before = join(tmp, 'before');
for (const name of readdirSync(MIGRATIONS.accounts).filter((n) => n < THIS))
  cpSync(join(MIGRATIONS.accounts, name), join(before, name), { recursive: true });

// toAgent.startRun's input as the last release stored it
function whole(issue: string, withId = true) {
  return JSON.stringify({
    runId: `run-${issue}`,
    issue: {
      ...(withId ? { id: issue } : {}),
      identifier: `ENG-${issue.length}`,
      title: `Title of ${issue}`,
      body: 'What it says.',
      url: `https://hub.example/docket/${issue}`,
      board: { id: 'b1', key: 'ENG', name: 'Engineering' },
      labels: ['bug'],
      priority: 2,
    },
    hints: { comments: ['see lib/main.dart'], links: [] },
    settings: { plans: 'risky', merge: 'ask', rounds: 3 },
    resume: false,
    earlier: ['run-old'],
  });
}

const CONTENT = ['title', 'body', 'labels', 'priority'];
const TRIMMED = new Set(['merged', 'stopped']);

// runs as the last release left them: over and in flight, with and without chats and a branch, with and without an id
function seed(path: string): Database {
  openDatabase(path, before).close();
  const db = new Database(path, { strict: true });
  const run = db.query('insert into runs (run_id, dispatch, saved, facts, updated_ms) values (?, ?, ?, ?, ?)');
  const saved = (stage: string) => JSON.stringify({ stage, context: { attempt: 1 } });
  const facts = (branch?: string) => JSON.stringify({ note: 'n', ...(branch ? { branch } : {}) });
  run.run('merged', whole('merged'), saved('merged'), facts('docket/eng-6-title'), 1000); // a chat, its branch kept
  run.run('stopped', whole('stopped'), saved('stopped'), facts(), 2000); // no chat
  run.run('failed', whole('failed'), saved('failed'), facts(), 3000); // a chat, no branch fact: kept
  run.run('working', whole('working'), saved('working'), facts('docket/eng-7-title'), 4000); // in flight: kept
  run.run('queued', whole('queued'), saved('queued'), facts(), 5000); // in flight: kept
  run.run('legacy', whole('legacy', false), saved('merged'), facts('docket/x'), 6000); // no id to ask Docket for: kept
  db.run("insert into chats (thread_id, purpose, run_id, created_ms) values ('t1', 'work', 'failed', 1)");
  db.run("insert into chats (thread_id, purpose, run_id, created_ms) values ('t2', 'work', 'merged', 1)");
  db.run(
    "insert into effects (run_id, key, lane, effect, state, due_ms, at_ms) values ('working', 'k1', 't3', '{}', 'pending', 0, 500)",
  );
  return db;
}

interface Row {
  run_id: string;
  dispatch: string;
  saved: string;
  facts: string;
  issue_key: string | null;
  board: string | null;
  identifier: string | null;
  stage: string;
}

interface Dispatch {
  issue: Record<string, unknown>;
}

const all = (db: Database) => db.query('select * from runs order by run_id').all() as Row[];
const dispatchOf = (row: Row | undefined) => JSON.parse(row?.dispatch ?? '{}') as Dispatch;
const counts = (db: Database) =>
  ['runs', 'effects', 'chats'].map((t) => (db.query(`select count(*) as n from ${t}`).get() as { n: number }).n);

test('over runs let go of the issue’s content and keep every id; the other runs keep what they read later', () => {
  const path = join(tmp, 'runs.db');
  const old = seed(path);
  const was = all(old);
  const countsBefore = counts(old);
  old.close();

  openDatabase(path, MIGRATIONS.accounts, 5_000).close();
  const now = new Database(path, { readonly: true, strict: true });
  expect(counts(now)).toEqual(countsBefore);
  const after = all(now);
  expect(after.map((r) => r.run_id)).toEqual(was.map((r) => r.run_id));
  for (const row of after) {
    const was1 = was.find((r) => r.run_id === row.run_id);
    // the issue's ids, the stage, the facts and the saved state are what they were
    expect(was1).toBeDefined();
    expect({ ...row, dispatch: '' }).toMatchObject({ ...was1, dispatch: '' });

    const issue = dispatchOf(row).issue;
    if (!TRIMMED.has(row.run_id)) {
      expect(row.dispatch).toBe(was1?.dispatch ?? '');
      continue;
    }
    expect(Object.keys(issue).toSorted()).toEqual(['board', 'id', 'identifier', 'url']);
    for (const key of CONTENT) expect(issue[key]).toBeUndefined();
    // nothing but the content went: the rest of the dispatch is as it was
    const kept = dispatchOf(was1).issue;
    expect(dispatchOf(row)).toEqual({
      ...dispatchOf(was1),
      issue: { id: kept['id'], identifier: kept['identifier'], url: kept['url'], board: { id: 'b1' } },
    });
  }
  expect(now.query('pragma foreign_key_check').all()).toEqual([]);
  now.close();

  // started again, nothing changes
  const first = new Database(path, { readonly: true, strict: true });
  const same = JSON.stringify(all(first));
  first.close();
  openDatabase(path, MIGRATIONS.accounts, 6_000).close();
  const again = new Database(path, { readonly: true, strict: true });
  expect(JSON.stringify(all(again))).toBe(same);
  again.close();
});

test('a copy of the database as it was is kept before the migration runs', () => {
  const path = join(tmp, 'kept', 'runs.db');
  seed(path).close();
  openDatabase(path, MIGRATIONS.accounts, 8_000).close();
  const copy = new Database(join(tmp, 'kept', 'backups', 'runs-8000.db'), { readonly: true, strict: true });
  expect(copy.query('select count(*) as n from runs').get()).toEqual({ n: 6 });
  expect(
    copy.query("select json_extract(dispatch, '$.issue.title') as title from runs where run_id = 'merged'").get(),
  ).toEqual({ title: 'Title of merged' });
  copy.close();
});
