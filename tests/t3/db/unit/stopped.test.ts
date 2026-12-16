// Which chats a usage limit stopped are settled since: the resumer drops their "continue", saying why.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stamp } from '#packages/t3/src/db/index.ts';
import { readSync } from '#tests/support/t3/read.ts';
import { closedBy, settled, SETTLED_BY } from '#packages/t3/src/db/stopped.ts';

const DDL = `
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
`;

const STOP = 1_800_000_000;
let dir = '';
let path = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3db-stopped-'));
  path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(DDL);
  const chat = db.prepare(
    'insert into orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json) values (?, ?, ?, ?, ?, ?, ?)',
  );
  const run = db.prepare('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?)');
  const said = db.prepare('insert into orchestration_v2_projection_messages values (?, ?, ?, ?, ?, ?, ?)');
  // each chat's stopped run is `s-<chat>`, ended at STOP
  const stopped = (id: string, payload: Record<string, unknown> = {}, deleted: string | null = null) => {
    chat.run(id, 'p', id, null, null, deleted, JSON.stringify(payload));
    run.run(`s-${id}`, id, 'failed', stamp(STOP - 600), stamp(STOP));
  };
  stopped('waiting', { settledOverride: 'active' });
  stopped('archived', { archivedAt: stamp(STOP + 60) });
  stopped('deleted', {}, stamp(STOP + 60));
  stopped('deleted-in-payload', { deletedAt: stamp(STOP + 60) });
  stopped('marked', { settledOverride: 'settled', settledAt: stamp(STOP + 60) });
  stopped('child', { settledOverride: 'settled', lineage: { parentThreadId: 'lead' } }); // T3 settles it itself
  stopped('wrote');
  said.run('m1', 'wrote', null, 'user', 0, stamp(STOP + 30), JSON.stringify({ text: 'never mind', createdBy: 'user' }));
  stopped('wrote-before');
  said.run('m2', 'wrote-before', null, 'user', 0, stamp(STOP - 900), JSON.stringify({ createdBy: 'user' }));
  stopped('noted'); // T3's own note or a companion's message is not the owner writing
  said.run('m3', 'noted', null, 'user', 0, stamp(STOP + 30), JSON.stringify({ createdBy: 'agent' }));
  stopped('finished');
  run.run('f2', 'finished', 'completed', stamp(STOP + 30), stamp(STOP + 90));
  stopped('started');
  run.run('g2', 'started', 'running', stamp(STOP + 30), null);
  stopped('queued'); // a run T3 keeps behind the paused turn is not a start
  run.run('q2', 'queued', 'queued', stamp(STOP + 30), null);
  stopped('earlier');
  run.run('e0', 'earlier', 'completed', stamp(STOP - 3600), stamp(STOP - 1200));
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('a stopped chat is settled when archived, deleted, marked settled, written in or run since', () => {
  const runs = [
    'waiting',
    'archived',
    'deleted',
    'deleted-in-payload',
    'marked',
    'child',
    'wrote',
    'wrote-before',
    'noted',
    'finished',
    'started',
    'queued',
    'earlier',
  ].map((c) => `s-${c}`);
  expect(readSync(path, (db) => settled(db, [...runs, 'gone']))).toEqual({
    's-archived': SETTLED_BY.archived,
    's-deleted': SETTLED_BY.deleted,
    's-deleted-in-payload': SETTLED_BY.deleted,
    's-marked': 'marked settled in T3',
    's-wrote': 'you wrote in it since',
    's-finished': 'a later run finished',
    's-started': 'started again since',
    gone: SETTLED_BY.deleted,
  });
});

test('a chat is closed when deleted, archived or marked settled (a child chat is not), else open', () => {
  const chat = (payload: Record<string, unknown>, deleted: string | null = null, parent: string | null = null) => ({
    deleted,
    payload,
    parent,
  });
  expect(closedBy(null)).toBe(SETTLED_BY.deleted);
  expect(closedBy(chat({}, stamp(STOP)))).toBe(SETTLED_BY.deleted);
  expect(closedBy(chat({ archivedAt: stamp(STOP) }))).toBe(SETTLED_BY.archived);
  expect(closedBy(chat({ settledOverride: 'settled' }))).toBe(SETTLED_BY.marked);
  expect(closedBy(chat({ settledOverride: 'settled' }, null, 'lead'))).toBe('');
  expect(closedBy(chat({ settledOverride: 'active' }))).toBe('');
});

test('no runs asked, nothing settled', () => {
  expect(readSync(path, (db) => settled(db, []))).toEqual({});
});
