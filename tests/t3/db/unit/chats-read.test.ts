// What a companion reads of its chats, answered by the agent's Accounts app from T3's database (db/snapshot.ts): a
// chat's snapshot and record, the chats with an open run, and the projects a new chat is routed by.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readKey, type Snapshot } from '@agentlab/core/bridge';
import { epochMs, stamp } from '#packages/t3/src/db/index.ts';
import { chatRecord, readChats, routing } from '#packages/t3/src/db/snapshot.ts';
import { readSync } from '#tests/support/t3/read.ts';

const LEAD = 'mcp:lead';
const QA = 'thread:provider:claudeAgent:native-thread:provider-thread%3Apending%253Aordinal%253A1%3Aadd228bb765d441b2';
const T3_CHILD = 'thread:delegated-task:command%3Amcp%3Adelegate-task%3Ae3a054a1';
const PARENT = { lineage: { parentThreadId: LEAD } };
const NOW = epochMs('2026-11-15T22:54:00Z');

// T3's own DDL for the tables the reads use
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
`;

let dir = '';
let path = '';
let db: Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 't3-chats-'));
  path = join(dir, 'statev2.sqlite');
  db = new Database(path);
  db.run(DDL);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function thread(id: string, title: string, updated: string | null, payload: unknown): void {
  db.run(
    'insert into orchestration_v2_projection_threads (thread_id, title, updated_at, payload_json) values (?, ?, ?, ?)',
    [id, title, updated, JSON.stringify(payload)],
  );
}

function run(
  n: number | string,
  tid: string,
  status: string | null,
  requested: string | null,
  completed: string | null,
  startedAt: string | null = null,
): void {
  db.run('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?)', [
    `r${n}`,
    tid,
    status,
    requested,
    completed,
    JSON.stringify({ startedAt }),
  ]);
}

function message(id: string, tid: string, role: string, at: string, payload: unknown): void {
  db.run(
    `insert into orchestration_v2_projection_messages (message_id, thread_id, role, streaming, created_at, payload_json)
     values (?, ?, ?, 0, ?, ?)`,
    [id, tid, role, at, JSON.stringify(payload)],
  );
}

// A lead with a Claude subagent (QA) and a T3 child that finished.
function chat(): void {
  thread(LEAD, 'Review', '2026-11-15T22:54:00Z', {});
  thread(QA, 'QA', '2026-11-15T22:53:50Z', PARENT);
  thread(T3_CHILD, 'Lane', '2026-11-15T22:50:00Z', PARENT);
  run(1, T3_CHILD, 'completed', '2026-11-15T22:40:00Z', '2026-11-15T22:50:00Z');
}

function read(tids: string[], now = NOW, restart = 0) {
  const chats = tids.map((t): [string, string] => [t, '9999']);
  return readSync(path, (t3) => readChats(t3, chats, now, restart));
}

function snap(tid: string, now = NOW, restart = 0): Snapshot {
  const got = read([tid], now, restart).snapshots[readKey(tid, '9999')];
  if (!got) throw new Error(`no snapshot of ${tid}`);
  return got;
}

const record = (tid: string) => readSync(path, (t3) => chatRecord(t3, tid));

function running(now = NOW): Record<string, boolean> {
  return Object.fromEntries(snap(LEAD, now).workers.map(([, title, r]) => [title ?? '', r]));
}

test('a Claude subagent works until its report reaches the lead', () => {
  // it has no T3 runs, so only the lead hearing back (by its agent id) ends it; the review must not end before
  chat();
  expect(running()).toEqual({ QA: true, Lane: false });
  const report = 'This agent\'s report was delivered to you as a message from "add228bb765d441b2".';
  message('m1', LEAD, 'user', '2026-11-15T22:56:16Z', { text: report });
  expect(running()).toEqual({ QA: false, Lane: false });
});

test('a subagent silent for twenty minutes counts as gone', () => {
  chat();
  expect(running(epochMs('2026-11-15T23:14:00Z'))['QA']).toBe(false);
});

test('a child run cut off by a restart is reported until resumed', () => {
  chat();
  run(2, T3_CHILD, 'interrupted', '2026-11-15T22:41:00Z', '2026-11-15T22:52:00Z');
  expect(snap(LEAD).interrupted_at).toBe('2026-11-15T22:52:00Z');
  run(3, T3_CHILD, 'running', '2026-11-15T22:53:00Z', null); // T3 resumed it
  expect(snap(LEAD).interrupted_at).toBeNull();
});

test('a cancelled run, or an interrupt, says whether a restart or its owner cut it', () => {
  thread('c', 'Cancelled', null, {});
  run(1, 'c', 'cancelled', '2026-11-15T22:30:00Z', '2026-11-15T22:40:00Z');
  const restarted = epochMs('2026-11-15T22:40:02Z'); // the T3 server started just after the cut
  expect(snap('c', NOW, restarted).last_cut).toBe('restart');
  expect(snap('c', NOW, epochMs('2026-11-15T22:00:00Z')).last_cut).toBe('owner'); // it started well before
  thread('d', 'Done', null, {});
  run(2, 'd', 'completed', '2026-11-15T22:30:00Z', '2026-11-15T22:40:00Z');
  expect(snap('d').last_cut).toBeNull();
});

test('a snapshot says why its chat is closed in T3, and says nothing while it is open', () => {
  thread('open', 'Open', null, { settledOverride: 'active' });
  thread('marked', 'Marked', null, { settledOverride: 'settled' });
  thread('archived', 'Archived', null, { archivedAt: '2026-11-15T23:00:00Z' });
  expect(snap('open').closed).toBe('');
  expect(snap('marked').closed).toBe('marked settled in T3');
  expect(snap('archived').closed).toContain('archived');
});

test('a snapshot tells when the newest run was asked for', () => {
  thread('c', 'Chat', null, {});
  expect(snap('c').requested).toBeNull();
  run(1, 'c', 'completed', '2026-11-15T20:00:00.000Z', '2026-11-15T20:10:00.000Z');
  run(2, 'c', 'running', '2026-11-15T22:00:00.000Z', null);
  expect(snap('c').requested).toBe('2026-11-15T22:00:00.000Z');
});

test('a snapshot tells whether the open run has started: a queued or preparing run has not', () => {
  thread('c', 'Chat', null, {});
  expect(snap('c')).toMatchObject({ running: false, started: false });
  run(1, 'c', 'interrupted', '2026-11-15T22:00:00.000Z', '2026-11-15T22:00:02.000Z');
  run(2, 'c', 'queued', '2026-11-15T22:01:00.000Z', null);
  expect(snap('c')).toMatchObject({ running: true, started: false });
  db.run("update orchestration_v2_projection_runs set status = 'running', payload_json = ? where run_id = 'r2'", [
    JSON.stringify({ startedAt: '2026-11-15T22:01:05.000Z' }),
  ]);
  expect(snap('c')).toMatchObject({ running: true, started: true });
});

test('a record tells the quick model what the chat is doing', () => {
  chat();
  const steps: [string, string, unknown, string][] = [
    [LEAD, 'reasoning', { text: 'I am checking the sweep tests' }, 'completed'],
    [LEAD, 'command_execution', { input: 'bun test sweep' }, 'failed'],
    [LEAD, 'assistant_message', { text: 'Fixing the failing sweep test now.' }, 'completed'],
    [T3_CHILD, 'assistant_message', { text: 'Lane done: no findings.' }, 'completed'],
  ];
  steps.forEach(([tid, type, payload, status], i) => {
    const columns = 'turn_item_id, thread_id, ordinal, type, status, payload_json';
    db.run(`insert into orchestration_v2_projection_turn_items (${columns}) values (?, ?, ?, ?, ?, ?)`, [
      `i${i + 1}`,
      tid,
      i + 1,
      type,
      status,
      JSON.stringify(payload),
    ]);
  });
  const rec = record(LEAD);
  expect(rec.steps[0]).toContain('reasoning: I am checking');
  expect(rec.steps[1]).toContain('command execution (failed): bun test sweep');
  expect(rec.worker_steps[T3_CHILD]?.at(-1)).toBe('assistant message: Lane done: no findings.');
});

test('open questions and errors are read from their rows', () => {
  chat();
  run('f', LEAD, 'failed', '2026-11-15T22:00:00Z', '2026-11-15T22:10:00Z');
  db.run(
    `insert into orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, kind, status, payload_json)
     values ('q1', ?, 'user_input', 'pending', '{}')`,
    [LEAD],
  );
  db.run(
    `insert into orchestration_v2_projection_turn_items (turn_item_id, thread_id, type, ordinal, payload_json)
     values ('e1', ?, 'error', 9, '{"message": "capacity"}')`,
    [LEAD],
  );
  expect(record(LEAD).question).toBe(true);
  expect(snap(LEAD).error).toBe('{"message":"capacity"}');
  db.run(
    `update orchestration_v2_projection_runtime_requests set payload_json = ? where runtime_request_id = 'q1'`,
    [JSON.stringify({ responseCapability: { type: 'message' } })], // answered by any message
  );
  expect(record(LEAD).question).toBe(false);
});

const ENDED = '2026-11-04T11:48:15.816Z';
// chat -> [status, end time] of its one run: every way T3 leaves a run, read the same before and after a refactor
const RUNS: Record<string, [string | null, string | null]> = {
  running: ['running', null],
  queued: ['queued', null],
  waiting: ['waiting', null],
  'cancelled-open': ['cancelled', null],
  'interrupted-open': ['interrupted', null],
  'odd-open': ['some_new_status', null],
  'null-open': [null, null],
  completed: ['completed', ENDED],
  failed: ['failed', ENDED],
  'running-ended': ['running', ENDED],
};
const OPEN = new Set(['running', 'queued', 'waiting', 'cancelled-open', 'interrupted-open', 'odd-open', 'null-open']);

test('golden: a run with no end time is running whatever its status', () => {
  thread('lead', 'lead', null, {});
  for (const [c, [status, ended]] of Object.entries(RUNS)) {
    thread(c, c, null, { lineage: { parentThreadId: 'lead' } });
    run(`-${c}`, c, status, `${c} asked`, ended);
  }
  // an open run comes first as the chat's latest, even before a later finished one
  thread('both', 'both', null, {});
  run('b1', 'both', 'cancelled', null, '2026-11-04T12:00:00.000Z');
  run('b2', 'both', 'queued', null, null);
  const chats = Object.keys(RUNS);
  const got = read([...chats, 'lead', 'both', 'completed']);
  const snaps = got.snapshots;
  const of = (c: string): Snapshot => {
    const s = snaps[readKey(c, '9999')];
    if (!s) throw new Error(`no snapshot of ${c}`);
    return s;
  };
  expect(new Set(chats.filter((c) => of(c).running))).toEqual(OPEN);
  expect(new Set(chats.filter((c) => got.open.includes(c)))).toEqual(OPEN);
  expect(Object.fromEntries(chats.map((c) => [c, record(c).open_since]))).toEqual(
    Object.fromEntries(chats.map((c) => [c, OPEN.has(c) ? `${c} asked` : null])),
  );
  expect(Object.fromEntries(of('lead').workers.map(([w, , r]) => [w, r]))).toEqual(
    Object.fromEntries(chats.map((c) => [c, OPEN.has(c)])),
  );
  expect(got.open).toContain('lead'); // through its workers
  expect([of('both').last_status, of('both').last_done]).toEqual(['queued', null]);
  expect([of('completed').running, of('completed').last_status, of('completed').last_done]).toEqual([
    false,
    'completed',
    ENDED,
  ]);
});

test("golden: T3 times read as epoch ms and now is written in T3's format", () => {
  expect(epochMs('2026-11-15T22:54:00Z')).toBe(1_794_783_240_000);
  expect(epochMs(ENDED)).toBe(epochMs('2026-11-04T11:48:15.816+00:00'));
  expect(epochMs(ENDED)).toBe(1_793_792_895_816);
  expect(epochMs('')).toBe(0);
  expect(epochMs(null)).toBe(0);
  const now = stamp();
  expect(now).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  expect(Math.abs(epochMs(now) - Date.now())).toBeLessThan(2000);
});

test('reading a chat costs the same queries however many workers it has', () => {
  chat();
  const spies = [spyOn(Database.prototype, 'prepare'), spyOn(Database.prototype, 'query')];
  const queries = (fn: () => unknown): number => {
    for (const s of spies) s.mockClear();
    fn();
    return spies.reduce((n, s) => n + s.mock.calls.length, 0);
  };
  const few = [queries(() => snap(LEAD)), queries(() => record(LEAD))];
  for (let n = 0; n < 4; n++) thread(`w${n}`, `Worker ${n}`, '2026-11-15T22:50:00Z', PARENT);
  expect([queries(() => snap(LEAD)), queries(() => record(LEAD))]).toEqual(few); // none per worker
  expect(few[0]).toBeGreaterThan(0);
});

test("the latest ask is the owner's only when they typed it in T3", () => {
  thread('T1', 'Chat', null, {});
  const add = db.prepare(
    `insert into orchestration_v2_projection_messages (message_id, thread_id, role, streaming, created_at, payload_json)
     values (?, 'T1', 'user', 0, ?, ?)`,
  );
  // T3's message payloads: the companion's ask (mcp), the owner typing (mobile), T3's own note (server), the companion's
  const payloads = JSON.parse(readFileSync(join(import.meta.dir, '..', 'fixtures', 'asks.json'), 'utf8')) as Record<
    string,
    unknown
  >[];
  const ask = (n: number): string | null => {
    add.run(`m${n}`, `2026-12-02T15:5${n}:00Z`, JSON.stringify(payloads[n]));
    return snap('T1').typed;
  };
  expect(ask(0)).toBeNull();
  expect(ask(1)).toBe('Why the PR title change');
  expect(ask(2)).toBe('Why the PR title change');
  expect(ask(3)).toBeNull();
});

test('a chat settled in T3 closes its usage-limit wait, one still waiting does not', () => {
  thread('settled', 'Settled review', null, { settledOverride: 'settled' });
  thread('waiting', 'Waiting review', null, {});
  run('s', 'settled', 'failed', '2026-11-15T20:00:00Z', '2026-11-15T20:10:00Z');
  run('w', 'waiting', 'failed', '2026-11-15T20:00:00Z', '2026-11-15T20:10:00Z');
  expect(record('settled').ended).toEqual(['rs', 'marked settled in T3']);
  expect(record('waiting').ended).toEqual(['rw', '']);
  expect(record('nothing').ended).toEqual(['', '']);
});

test("routing reads the projects and each newest chat's repositories", () => {
  const project = db.prepare('insert into projection_projects (project_id, title, workspace_root) values (?, ?, ?)');
  project.run('p1', 'Acme App', '/workspace/acme-app');
  project.run('p2', 'node-api', '/workspace/acme-app/apps/node-api');
  const insert = db.prepare(
    'insert into orchestration_v2_projection_threads (thread_id, project_id, title, created_at, payload_json) values (?, ?, ?, ?, ?)',
  );
  const prs = (...repos: string[]) => JSON.stringify({ pullRequests: repos.map((repository) => ({ repository })) });
  insert.run('t1', 'p2', 'Older', '2026-01-01T00:00:01Z', prs('Example/App', 'example/app', 'Other/Thing'));
  insert.run('t2', 'p1', 'Newer', '2026-01-01T00:00:02Z', '{}');
  const got = readSync(path, (t3) => routing(t3, 1500));
  expect(got.projects).toEqual([
    { id: 'p1', title: 'Acme App', root: '/workspace/acme-app' },
    { id: 'p2', title: 'node-api', root: '/workspace/acme-app/apps/node-api' },
  ]);
  expect(got.chats).toEqual([
    { project: 'p1', title: 'Newer', repos: [] },
    { project: 'p2', title: 'Older', repos: ['example/app', 'other/thing'] },
  ]);
});
