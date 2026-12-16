// Which pending T3 requests wait on the owner: the "needs you" count and the chat list agree.
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { activity } from '#packages/t3/src/db/activity.ts';
import { readSync } from '#tests/support/t3/read.ts';

const CHECKS = '/state/checks';
const NOW = Date.parse('2026-12-14T12:00:00Z');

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
  dir = mkdtempSync(join(tmpdir(), 't3-activity-'));
  path = join(dir, 'statev2.sqlite');
  db = new Database(path);
  db.run(DDL);
  db.run("insert into projection_projects values ('checks', 'Watch checks', ?, null)", [CHECKS]);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

// A chat with one pending request
function asking(id: string, payload: unknown = {}, project: string | null = null, deleted: string | null = null): void {
  db.run(
    'insert into orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, deleted_at, payload_json) values (?, ?, ?, ?, ?, ?)',
    [id, project, id, '2026-12-14T11:00:00Z', deleted, JSON.stringify(payload)],
  );
  db.run(
    "insert into orchestration_v2_projection_runtime_requests values (?, ?, 'mcp-elicitation', 'pending', '2026-12-14T11:00:00Z', '{}')",
    [`req-${id}`, id],
  );
}

const read = () => readSync(path, (t3) => activity(t3, CHECKS, NOW));
const waitingChats = () =>
  read()
    .chats.filter((c) => c.waiting)
    .map((c) => c.thread);

test('a pending request in an ordinary chat counts and marks its chat waiting', () => {
  asking('ordinary');
  asking('unsettled', { settledOverride: 'active' });
  expect(read().waiting).toBe(2);
  expect(waitingChats().toSorted()).toEqual(['ordinary', 'unsettled']);
});

test.each([
  ['settled', { settledOverride: 'settled' }],
  ['a delegated child settled in T3', { settledOverride: 'settled', lineage: { parentThreadId: 'lead' } }],
  ['archived', { archivedAt: '2026-12-14T11:30:00Z' }],
  ['a subagent', { lineage: { parentThreadId: 'lead', relationshipToParent: 'subagent' } }],
])('a pending request in %s chat is not counted and its chat is not waiting', (_, payload) => {
  asking('quiet', payload);
  expect(read().waiting).toBe(0);
  expect(waitingChats()).toEqual([]);
});

test('a pending request in a deleted chat or a checks chat is not counted either', () => {
  asking('gone', {}, null, '2026-12-14T11:30:00Z');
  asking('check', {}, 'checks');
  expect(read().waiting).toBe(0);
  expect(waitingChats()).toEqual([]);
});

test('the count and the waiting chats agree when chats mix', () => {
  asking('ordinary');
  asking('settled', { settledOverride: 'settled' });
  asking('archived', { archivedAt: '2026-12-14T11:30:00Z' });
  asking('sub', { lineage: { relationshipToParent: 'subagent' } });
  const got = read();
  expect(got.waiting).toBe(1);
  expect(got.chats.filter((c) => c.waiting).map((c) => c.thread)).toEqual(['ordinary']);
});
