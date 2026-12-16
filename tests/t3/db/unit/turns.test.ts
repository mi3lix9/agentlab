// A chat's turn as T3's database shows it: which run is the newest and when it was asked and ended, and the message
// ids that landed.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stamp } from '#packages/t3/src/db/index.ts';
import { readSync } from '#tests/support/t3/read.ts';
import { landed, readTurn } from '#packages/t3/src/db/turns.ts';

const DDL = `
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text, payload_json text);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
`;

const START = 1_800_000_000; // the running T3 server's start
let dir = '';
let path = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3db-turns-'));
  path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(DDL);
  const chat = db.prepare(
    "insert into orchestration_v2_projection_threads (thread_id, project_id, title, payload_json) values (?, 'p', ?, ?)",
  );
  const run = db.prepare('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?, ?)');
  const said = db.prepare('insert into orchestration_v2_projection_messages values (?, ?, null, ?, 0, ?, ?)');
  for (const id of ['cut', 'stopped', 'queued-cancel', 'going', 'typed', 'archived']) {
    chat.run(id, id, JSON.stringify(id === 'archived' ? { archivedAt: stamp(START) } : {}));
  }
  run.run('c1', 'cut', 'interrupted', stamp(START - 600), stamp(START - 5), '{}');
  run.run('s1', 'stopped', 'interrupted', stamp(START + 600), stamp(START + 900), '{}');
  // a turn cut by the restart, then a queued message T3 cancelled at once, asked earlier: the cut still shows (#189)
  run.run('q1', 'queued-cancel', 'interrupted', stamp(START - 600), stamp(START - 4), '{}');
  run.run('q2', 'queued-cancel', 'cancelled', stamp(START - 700), stamp(START - 700), '{}');
  run.run('g1', 'going', 'completed', stamp(START - 600), stamp(START - 500), '{}');
  run.run('g2', 'going', 'running', stamp(START + 10), null, '{}');
  run.run('t1', 'typed', 'completed', stamp(START + 10), stamp(START + 20), JSON.stringify({ userMessageId: 'u1' }));
  said.run('u1', 'typed', 'user', stamp(START + 10), JSON.stringify({ text: 'go on', createdBy: 'user' }));
  said.run('docket-k1', 'typed', 'user', stamp(START + 30), JSON.stringify({ text: 'reminder', createdBy: 'agent' }));
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('a chat’s turn', () => {
  const turn = (thread: string) => readSync(path, (db) => readTurn(db, thread));

  test('its newest run, with when it was asked for and when it ended', () => {
    expect(turn('cut')).toMatchObject({
      ran: true,
      run: 'c1',
      status: 'interrupted',
      requested: START - 600,
      ended: START - 5,
      limit: false,
    });
    expect(turn('stopped')).toMatchObject({ run: 's1', status: 'interrupted', requested: START + 600 });
  });

  test('the newest run is the one that ended last: a queued message cancelled early never hides a cut', () => {
    expect(turn('queued-cancel')).toMatchObject({ run: 'q1', status: 'interrupted' });
  });

  test('a run going shows going; the owner typing it in T3 says so; an archived chat is gone', () => {
    expect(turn('going')).toMatchObject({ run: 'g2', going: [{ thread: 'going', status: 'running' }] });
    expect(turn('typed')).toMatchObject({ status: 'completed', byOwner: true, activity: START + 30 });
    expect(turn('archived')).toMatchObject({ ran: false, run: '', gone: 'archived' });
  });

  test('a message sent with an id of ours shows once it landed', () => {
    expect(readSync(path, (db) => landed(db, ['docket-k1', 'docket-k2']))).toEqual(new Set(['docket-k1']));
  });
});
