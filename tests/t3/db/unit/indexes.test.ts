// The hot reads of T3's database, on a mixed fixture with T3's own indexes: the answers, and that they use an index.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activity } from '#packages/t3/src/db/activity.ts';
import { childrenOf } from '#packages/t3/src/db/chats.ts';
import { stamp } from '#packages/t3/src/db/index.ts';
import { readChats, workersOf, type Child } from '#packages/t3/src/db/snapshot.ts';
import { limited } from '#packages/t3/src/db/stopped.ts';
import { busy, inflight } from '#packages/t3/src/db/worktrees.ts';
import { readSync } from '#tests/support/t3/read.ts';

// T3's tables and the indexes of them the reads rely on, as T3 makes them
const DDL = `
create table projection_projects (project_id text primary key, title text, workspace_root text, deleted_at text);
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text, payload_json text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text not null,
  kind text, status text, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
create index orchestration_v2_projection_threads_root_thread_idx on orchestration_v2_projection_threads(
  case when json_valid(payload_json) then json_extract(payload_json, '$.lineage.rootThreadId') end);
create index orchestration_v2_projection_runs_thread_status_idx on orchestration_v2_projection_runs(thread_id, status);
create index orchestration_v2_projection_runs_run_status_idx on orchestration_v2_projection_runs(run_id, status);
create index orchestration_v2_projection_runs_recovery_idx on orchestration_v2_projection_runs(status, thread_id)
  where status in ('queued', 'preparing', 'starting', 'running', 'waiting');
create index orchestration_v2_projection_runs_last_executed_idx on orchestration_v2_projection_runs(
  thread_id, (completed_at is null) desc, completed_at desc, run_id desc)
  where status <> 'queued' and not (status = 'cancelled' and json_extract(payload_json, '$.startedAt') is null);
create index orchestration_v2_projection_runs_hidden_items_idx on orchestration_v2_projection_runs(thread_id, status, run_id)
  where status in ('rolled_back', 'queued', 'cancelled');
`;

const NOW = Date.parse('2026-11-15T12:00:00Z');
const AGO = (minutes: number) => stamp(NOW - minutes * 60_000);

let dir = '';
let path = '';

const under = (parent: string, root: string, more: object = {}) => ({
  lineage: { parentThreadId: parent, rootThreadId: root },
  ...more,
});

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3-indexes-'));
  path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(DDL);
  db.run("insert into projection_projects values ('p1', 'One', '/w/one', null), ('p2', 'Two', '/w/two', null)");
  const thread = (id: string, project: string, payload: object, deleted: string | null = null) => {
    db.run(
      'insert into orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json) values (?, ?, ?, ?, ?, ?, ?)',
      [id, project, id, AGO(90), AGO(5), deleted, JSON.stringify(payload)],
    );
  };
  thread('lead', 'p1', { createdBy: 'user' });
  thread('worker', 'p1', under('lead', 'lead'));
  thread('grandchild', 'p1', under('worker', 'lead'));
  thread('archived', 'p1', under('lead', 'lead', { archivedAt: AGO(3) }));
  thread('deleted', 'p1', under('lead', 'lead'), AGO(3));
  thread('other', 'p2', { createdBy: 'user' });
  thread('other-child', 'p2', under('other', 'other'));
  thread('old', 'p2', { createdBy: 'user' });
  thread('old-child', 'p2', { parentThreadId: 'old' }); // from before lineage
  thread('settled', 'p2', { settledOverride: 'settled' });
  const run = (id: string, chat: string, status: string, ended: string | null) => {
    db.run('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?)', [
      id,
      chat,
      status,
      AGO(60),
      ended,
      '{}',
    ]);
  };
  run('done', 'lead', 'completed', AGO(30));
  run('going', 'worker', 'running', null);
  run('queued', 'other', 'queued', null);
  run('new-status', 'other-child', 'paused_by_t3', null); // a status T3 might add: still in progress
  run('cancelled', 'archived', 'cancelled', AGO(20));
  run('failed', 'old', 'failed', AGO(10));
  run('interrupted', 'deleted', 'interrupted', AGO(10));
  run('rolled', 'settled', 'rolled_back', AGO(10));
  run('limit-old', 'grandchild', 'failed', AGO(60 * 30));
  run('limit', 'settled', 'failed', AGO(5));
  thread('odd', 'p2', {});
  thread('never', 'p2', {});
  run('completed-open', 'odd', 'completed', null);
  run('cancelled-open', 'never', 'cancelled', null);
  for (const [id, chat] of [
    ['limit-old', 'grandchild'],
    ['limit', 'settled'],
  ] as const)
    db.run('insert into orchestration_v2_projection_turn_items values (?, ?, ?, 1, ?, ?, ?)', [
      `error-${id}`,
      chat,
      id,
      'error',
      'failed',
      JSON.stringify({ runId: id, failure: { class: 'usage_limit' } }),
    ]);
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('a chat’s workers are those it started, whatever their state or age', () => {
  const sorted = (chat: string) => readSync(path, (db) => childrenOf(db, chat)).toSorted();
  expect(sorted('lead')).toEqual(['archived', 'deleted', 'worker']);
  expect(sorted('worker')).toEqual(['grandchild']);
  expect(sorted('old')).toEqual(['old-child']);
  expect(sorted('grandchild')).toEqual([]);
  const many: Map<string, Child[]> = readSync(path, (db) => workersOf(db, ['lead', 'other', 'old']));
  const found = Object.fromEntries(
    [...many].map(([lead, kids]) => [
      lead,
      kids.map((kid) => ({ id: kid[0], open: kid[3] })).toSorted((a, b) => a.id.localeCompare(b.id)),
    ]),
  );
  expect(found).toEqual({
    lead: [
      { id: 'archived', open: false },
      { id: 'deleted', open: false },
      { id: 'worker', open: true },
    ],
    other: [{ id: 'other-child', open: true }],
    old: [{ id: 'old-child', open: false }],
  });
});

test('runs in progress and open chats are found as before', () => {
  expect(readSync(path, (db) => busy(db))).toBe(true);
  expect(
    readSync(path, (db) => inflight(db))
      .map(([run]) => run)
      .toSorted(),
  ).toEqual(['going', 'new-status', 'queued']);
  const { open } = readSync(path, (db) => readChats(db, [], NOW, 0));
  // 'odd' and 'never' have finished statuses but no end time: open all the same
  expect(open.toSorted()).toEqual(['lead', 'never', 'odd', 'other', 'other-child', 'worker']);
  const now = readSync(path, (db) => activity(db, '/state/checks', NOW));
  expect([now.running, now.background]).toEqual([2, 0]); // running and queued, not a status T3 has yet to name
  expect(now.failedChats.map((c) => c.thread)).toEqual(['old']);
});

test('a usage limit stop counts from a chat’s latest run, within the window', () => {
  expect(readSync(path, (db) => limited(db, NOW)).map((x) => x.run)).toEqual(['limit']);
});

test('the reads made many times a minute use T3’s indexes', () => {
  const spy = spyOn(Database.prototype, 'query');
  readSync(path, (db) => readChats(db, [['lead', AGO(60)]], NOW, 0));
  readSync(path, (db) => busy(db));
  readSync(path, (db) => inflight(db));
  readSync(path, (db) => childrenOf(db, 'lead'));
  const statements = new Set(spy.mock.calls.map(([sql]) => sql));
  spy.mockRestore();
  const db = new Database(path, { readonly: true });
  const scans = [...statements]
    .filter((sql) => sql.startsWith('select'))
    .flatMap((sql) => db.query<{ detail: string }, []>(`explain query plan ${sql}`).all())
    .map((step) => step.detail)
    // a scan of the runs is only allowed on an index (a partial one holds just the rows it names)
    .filter((detail) => /^SCAN (child|orchestration_v2_projection_(threads|runs))(?! USING)/.test(detail));
  db.close();
  expect(statements.size).toBeGreaterThan(5);
  expect(scans).toEqual([]);
});
