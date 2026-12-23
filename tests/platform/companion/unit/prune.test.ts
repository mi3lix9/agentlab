// CompanionStore.prune: the history setting deletes events and sent messages past its age, except those of a task
// still running, in batches.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CompanionStore } from '#packages/platform/src/companion/store.ts';

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2030, 0, 1);

let dir: string;
let store: CompanionStore;

// each test has a store of its own: tests run in any order
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'companion-prune-'));
  store = new CompanionStore({ name: 'leafy', agent: 'sara', dir, schema: [] });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const client = () => store.db.$client;
const count = (table: string): number =>
  (client().query(`select count(*) as n from ${table}`).get() as { n: number }).n;
const titles = (table: string): string[] =>
  (client().query(`select title from ${table} order by title`).all() as { title: string }[]).map((r) => r.title);

// a task row in this status
const task = (id: string, status: string): void => {
  client()
    .query('insert into tasks (id, thread_id, status, created_ms, updated_ms) values (?, ?, ?, 0, 0)')
    .run(id, `thread-${id}`, status);
};

// an event and a sent message of this age (days) and task, each titled `title`
const history = (title: string, days: number, taskId: string | null): void => {
  const at = NOW - days * DAY;
  store.event('trace', title, { at, ...(taskId ? { task: taskId } : {}), to: 'Alex', detail: 'names and text' });
  store.sent({ source: 'message', title, text: 'message text', to: 'Alex', ...(taskId ? { task: taskId } : {}) });
  client().query('update messages set at_ms = ?1 where title = ?2').run(at, title);
};

test('what is older goes, what is newer stays, and a running task keeps all of its history', () => {
  task('running', 'working');
  task('asked', 'waiting');
  task('resting', 'paused');
  task('finished', 'done');
  history('recent', 10, null);
  history('old, no task', 120, null);
  history('old, finished task', 120, 'finished');
  history('old, unknown task', 120, 'gone-from-tasks');
  history('old, running task', 400, 'running');
  history('old, waiting task', 400, 'asked');
  history('old, paused task', 400, 'resting');
  history('recent, finished task', 20, 'finished');

  const removed = store.prune(NOW - 90 * DAY);

  expect(removed).toBe(6); // three old events and three old messages
  const kept = ['old, paused task', 'old, running task', 'old, waiting task', 'recent', 'recent, finished task'];
  expect(titles('events')).toEqual(kept);
  expect(titles('messages')).toEqual(kept);
  expect(count('tasks')).toBe(4);
});

test('a first run over many rows removes them all, in batches', () => {
  client().run(`insert into events (at_ms, kind, title, task, ok)
    with recursive n(i) as (select 1 union all select i + 1 from n where i < 12000)
    select 1000 + i, 'trace', 'bulk', null, 1 from n`);
  expect(store.prune(NOW - 90 * DAY)).toBe(12_000);
  expect(titles('events')).not.toContain('bulk');
});

test('nothing is removed when nothing is old', () => {
  history('recent', 10, null);
  history('older', 60, 'gone-from-tasks');
  expect(store.prune(NOW - 90 * DAY)).toBe(0);
  expect(count('events')).toBe(2);
  expect(count('messages')).toBe(2);
});
