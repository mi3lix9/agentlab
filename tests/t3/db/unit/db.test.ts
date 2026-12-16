import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';
import {
  answeredByMessage,
  epochMs,
  inProgress,
  isActive,
  isAsk,
  isOpen,
  isOpenChat,
  isSubagent,
  isWorker,
  Message,
  newestOwnerChat,
  parentOf,
  query,
  readT3,
  Request,
  Run,
  stamp,
  textOf,
  Thread,
} from '#packages/t3/src/db/index.ts';
import { readSync } from '#tests/support/t3/read.ts';

// T3's own DDL for the tables agentlab reads (the columns T3 declares, more than these readers use)
const DDL = `
create table projection_projects (project_id text primary key, title text, workspace_root text, deleted_at text);
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_runtime_requests (runtime_request_id text primary key, thread_id text not null,
  kind text, status text, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
`;

let dir = '';
let path = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3db-'));
  path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(DDL);
  const thread = db.prepare(
    'insert into orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json) values (?, ?, ?, ?, ?, ?, ?)',
  );
  thread.run('lead', 'p', 'Lead', '2026-11-04T10:00:00.000Z', null, null, JSON.stringify({ createdBy: 'user' }));
  thread.run(
    'w1',
    'p',
    'Worker',
    null,
    null,
    null,
    JSON.stringify({ creationSource: 'mcp', lineage: { parentThreadId: 'lead' } }),
  );
  thread.run(
    'old',
    'p',
    'Old worker',
    null,
    null,
    null,
    JSON.stringify({ creationSource: 'provider', parentThreadId: 'lead' }),
  );
  thread.run(
    'sub',
    'p',
    'Sub',
    null,
    null,
    null,
    JSON.stringify({ lineage: { parentThreadId: 'lead', relationshipToParent: 'subagent' } }),
  );
  const run = db.prepare('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?)');
  run.run('r1', 'lead', 'running', null, null);
  run.run('r2', 'w1', 'completed', null, '2026-11-04T11:00:00.000Z');
  run.run('r3', 'old', 'interrupted', null, null);
  run.run('r4', 'sub', 'mystery', null, null);
  const message = db.prepare('insert into orchestration_v2_projection_messages values (?, ?, ?, ?, ?, ?, ?)');
  message.run('m1', 'lead', 'r1', 'user', 0, null, JSON.stringify({ text: 'hi', createdBy: 'user' }));
  message.run('m2', 'w1', 'r2', 'user', 0, null, JSON.stringify({ text: 'task', creationSource: 'mcp' }));
  message.run('m3', 'lead', 'r1', 'assistant', 0, null, JSON.stringify({ text: 'PR updated' }));
  const request = db.prepare('insert into orchestration_v2_projection_runtime_requests values (?, ?, ?, ?, ?, ?)');
  request.run('q1', 'lead', 'user-input', 'pending', null, JSON.stringify({ responseCapability: { type: 'message' } }));
  request.run('q2', 'lead', 'approval', 'pending', null, JSON.stringify({}));
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the named reads', () => {
  test('a run is open without an end time, in progress without a finished status, active only when named', () => {
    const ids = (where: ReturnType<typeof isOpen>) =>
      readSync(path, (db) =>
        query(() =>
          db
            .select({ id: Run.runId })
            .from(Run)
            .where(where)
            .all()
            .map((r) => r.id)
            .sort(),
        ),
      );
    expect(ids(isOpen())).toEqual(['r1', 'r3', 'r4']);
    expect(ids(inProgress())).toEqual(['r1', 'r4']);
    expect(ids(isActive())).toEqual(['r1']);
  });

  test('workers come from the API, subagents are part of their lead, and the lead is found either way', () => {
    readSync(path, (db) =>
      query(() => {
        const workers = db.select({ id: Thread.threadId }).from(Thread).where(isWorker()).all();
        expect(workers.map((t) => t.id).sort()).toEqual(['old', 'w1']);
        expect(db.select({ id: Thread.threadId }).from(Thread).where(isSubagent()).all()).toEqual([{ id: 'sub' }]);
        const lead = alias(Thread, 'lead');
        const rows = db
          .select({ id: Thread.threadId, lead: lead.title })
          .from(Thread)
          .innerJoin(lead, eq(lead.threadId, parentOf(Thread.payload)))
          .all();
        expect(rows.map((r) => `${r.id}<${r.lead ?? ''}`).sort()).toEqual(['old<Lead', 'sub<Lead', 'w1<Lead']);
      }),
    );
  });

  test('asks are typed in T3 or sent through its API; T3 notes are not', () => {
    readSync(path, (db) =>
      query(() => {
        const asks = db
          .select({ text: textOf(Message.payload) })
          .from(Message)
          .where(isAsk())
          .all();
        expect(new Set(asks.map((m) => m.text))).toEqual(new Set(['hi', 'task']));
      }),
    );
  });

  test('a question answered by any message is told apart from one that blocks', () => {
    readSync(path, (db) =>
      query(() => {
        const rows = db
          .select({ id: Request.runtimeRequestId })
          .from(Request)
          .where(and(eq(Request.threadId, 'lead'), eq(answeredByMessage(), true)))
          .all();
        expect(rows).toEqual([{ id: 'q1' }]);
      }),
    );
  });

  test('the database is opened read-only', () => {
    expect(() => readSync(path, (db) => query(() => db.update(Run).set({ status: 'x' }).run()))).toThrow();
  });

  test('a database that is not there fails as a T3DbError', () => {
    const missing = Effect.runSync(Effect.flip(readT3(join(dir, 'missing.sqlite'), () => Effect.void)));
    expect(missing._tag).toBe('T3DbError');
  });

  test("the newest chat is the owner's own, never a worker or subagent", () => {
    expect(readSync(path, (db) => newestOwnerChat(db, '/none'))).toBe('lead');
  });
});

describe("the owner's newest open chat", () => {
  const CHECKS = '/state/checks';
  let chatsPath = '';
  let made = 0;

  beforeEach(() => {
    chatsPath = join(dir, `chats-${made++}.sqlite`);
    const db = new Database(chatsPath);
    db.run(DDL);
    db.run("insert into projection_projects values ('app', 'App', '/w/app', null), ('checks', 'Checks', ?, null)", [
      CHECKS,
    ]);
    const thread = db.prepare(
      'insert into orchestration_v2_projection_threads (thread_id, project_id, title, updated_at, deleted_at, payload_json) values (?, ?, ?, ?, ?, ?)',
    );
    const own = (id: string, at: string, extra: object = {}, project = 'app', deleted: string | null = null) =>
      thread.run(id, project, id, at, deleted, JSON.stringify({ createdBy: 'user', ...extra }));
    own('open-old', '2026-12-01T10:00:00.000Z');
    own('settled', '2026-12-05T10:00:00.000Z', { settledOverride: 'settled' });
    own('archived', '2026-12-06T10:00:00.000Z', { archivedAt: '2026-12-06T11:00:00.000Z' });
    own('deleted', '2026-12-07T10:00:00.000Z', {}, 'app', '2026-12-07T11:00:00.000Z');
    own('check', '2026-12-08T10:00:00.000Z', {}, 'checks');
    own('worker', '2026-12-09T10:00:00.000Z', { creationSource: 'mcp' });
    own('unsettled', '2026-12-03T10:00:00.000Z', { settledOverride: 'unsettled' });
    thread.run(
      'sub',
      'app',
      'sub',
      '2026-12-10T10:00:00.000Z',
      null,
      JSON.stringify({ createdBy: 'user', lineage: { relationshipToParent: 'subagent' } }),
    );
    thread.run('notice', 'app', 'notice', '2026-12-11T10:00:00.000Z', null, JSON.stringify({ createdBy: 'agent' }));
    db.close();
  });

  const newest = () => readSync(chatsPath, (db) => newestOwnerChat(db, CHECKS));
  const settle = (thread: string, fields: object) => {
    const db = new Database(chatsPath);
    db.run(
      'update orchestration_v2_projection_threads set payload_json = json_patch(payload_json, ?) where thread_id = ?',
      [JSON.stringify(fields), thread],
    );
    db.close();
  };

  test('settled, archived, deleted, check, worker and subagent chats are never picked', () => {
    expect(newest()).toBe('unsettled');
  });

  test('a chat the owner settles drops out and one they reopen is back', () => {
    settle('unsettled', { settledOverride: 'settled' });
    expect(newest()).toBe('open-old');
    settle('unsettled', { settledOverride: 'unsettled' });
    expect(newest()).toBe('unsettled');
  });

  test('a chat is open until it is settled, archived or deleted, whoever started it', () => {
    const open = (thread: string) => readSync(chatsPath, (db) => isOpenChat(db, thread, CHECKS));
    expect([open('notice'), open('open-old'), open('settled'), open('archived'), open('deleted')]).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    expect([open('check'), open('sub'), open('missing')]).toEqual([false, false, false]);
  });

  test('no open chat is an empty answer', () => {
    for (const id of ['open-old', 'unsettled']) settle(id, { archivedAt: '2026-12-12T10:00:00.000Z' });
    expect(newest()).toBe('');
  });
});

describe("T3's time format", () => {
  test('stamp writes milliseconds and Z, epochMs reads it back', () => {
    expect(stamp(1_800_000_000_123)).toBe('2027-01-15T08:00:00.123Z');
    expect(epochMs('2027-01-15T08:00:00.123Z')).toBe(1_800_000_000_123);
  });

  test('no time is 0; a broken one is an error', () => {
    expect(epochMs(null)).toBe(0);
    expect(epochMs('')).toBe(0);
    expect(() => epochMs('yesterday')).toThrow(RangeError);
  });
});
