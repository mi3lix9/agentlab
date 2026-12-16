// How a chat's newest run ended, as the watches ask it: why it failed, and the usage limit's reset.
import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runsOf } from '#packages/t3/src/db/chats.ts';
import { stamp } from '#packages/t3/src/db/index.ts';
import { readSync } from '#tests/support/t3/read.ts';

const DDL = `
create table orchestration_v2_projection_threads (thread_id text primary key, project_id text, title text,
  runtime_mode text, created_at text, updated_at text, deleted_at text, payload_json text not null);
create table orchestration_v2_projection_runs (run_id text primary key, thread_id text not null, status text,
  requested_at text, completed_at text);
create table orchestration_v2_projection_turn_items (turn_item_id text primary key, thread_id text not null,
  run_id text, ordinal integer, type text, status text, payload_json text not null);
create table orchestration_v2_projection_messages (message_id text primary key, thread_id text not null, run_id text,
  role text, streaming integer, created_at text, payload_json text not null);
`;

const STOP = 1_800_000_000_000;
let dir = '';
let path = '';

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 't3db-runs-'));
  path = join(dir, 'statev2.sqlite');
  const db = new Database(path);
  db.run(DDL);
  const chat = db.prepare(
    'insert into orchestration_v2_projection_threads (thread_id, project_id, title, created_at, updated_at, deleted_at, payload_json) values (?, ?, ?, ?, ?, ?, ?)',
  );
  const run = db.prepare('insert into orchestration_v2_projection_runs values (?, ?, ?, ?, ?)');
  const item = db.prepare('insert into orchestration_v2_projection_turn_items values (?, ?, ?, ?, ?, ?, ?)');
  for (const id of ['overloaded', 'limited', 'plain', 'finished']) {
    chat.run(id, 'p', id, null, null, null, '{}');
    run.run(`r-${id}`, id, id === 'finished' ? 'completed' : 'failed', stamp(STOP - 60_000), stamp(STOP));
  }
  item.run(
    'i1',
    'overloaded',
    'r-overloaded',
    1,
    'error',
    'done',
    JSON.stringify({ runId: 'r-overloaded', title: 'Overloaded' }),
  );
  item.run(
    'i2',
    'limited',
    'r-limited',
    1,
    'error',
    'done',
    JSON.stringify({
      runId: 'r-limited',
      failure: { class: 'usage_limit', resetAt: new Date(STOP + 3_600_000).toISOString() },
    }),
  );
  db.close();
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('a failed run says why, and a usage limit says when it resets', () => {
  const read = (thread: string) => readSync(path, (db) => runsOf(db, thread));
  expect(read('overloaded')).toMatchObject({ last: 'failed', error: 'Overloaded' });
  expect(read('overloaded').limit).toBeUndefined();
  expect(read('limited').limit).toBe(STOP + 3_600_000);
  expect(read('plain')).toEqual({ going: [], last: 'failed', ended: STOP });
  expect(read('finished')).toEqual({ going: [], last: 'completed', ended: STOP });
});
