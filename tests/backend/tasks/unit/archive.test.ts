// A finished task nothing watches stays in companion.db alone: a start keeps the live tasks, the rest are read when asked
// for, kept while something asks, dropped after, and never lost.
import { ROUTE, fresh } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, setSystemTime, test } from 'bun:test';
import { DAY_MS, MINUTE_MS, stamp } from '@agentlab/platform/utils/time';
import { posts } from '#backend/src/features/posts/index.ts';
import { idle, settled } from '#backend/src/features/tasks/utils/follow.ts';
import { useService } from '#backend/src/core/companion-runtime.ts';
import { ledger, machine, store, TasksService, type Task } from '#backend/src/features/tasks/index.ts';

beforeEach(fresh);
// What a test saved stays in companion.db: every stored task is taken out, so the next test, in whatever order, starts with none.
afterEach(() => {
  setSystemTime();
  for (const { id } of useService(TasksService, (r) => r.listing)) store.taskOf(id);
  for (const k of Object.keys(store.state.tasks)) delete store.state.tasks[k];
  store.save();
});

const old = (): string => stamp(Date.now() - 5 * DAY_MS);

// A finished task from five days ago, saved.
function finished(ts: string, extra: Partial<Task> = {}): Task {
  const t = store.newTask('C1', ts, `T${ts}`, `Chat ${ts}`, `f${ts}`, ts, null, ROUTE, {
    start: old(),
    ended: old(),
    ...extra,
  });
  t.turn = { n: 1, by: 'owner', state: 'ended', outcome: 'answered', at: 0, ended: 0 };
  machine.restoreTask(t);
  store.save();
  return t;
}

const inMemory = (): string[] => Object.keys(store.state.tasks).sort();

// What a restart keeps: the saved tasks read again.
const restart = (): string[] => {
  store.reload();
  return inMemory();
};

test('a task is settled when it ended past the follow window and nothing of it is open', () => {
  const at = Date.now();
  const base = { start: old(), ended: old(), turn: { state: 'ended' } } as Task;
  expect(settled(base, at)).toBe(true);
  expect(settled({ ...base, start: stamp(at - 1000), ended: '' }, at)).toBe(false); // began lately
  expect(settled({ ...base, ended: stamp(at - 1000) }, at)).toBe(false); // ended lately
  expect(settled({ ...base, turn: { state: 'running' } }, at)).toBe(false);
  const kept: Partial<Task>[] = [
    { case: {} as Task['case'] },
    { mirror: {} as Task['mirror'] },
    { owner_dm: '1.1' },
    { moved: true },
    { queue: [{}] as Task['queue'] },
    { paused: {} as Task['paused'] },
    { retry: { state: 'waiting', count: 1, at: 0 } },
    { poll: 'p1' },
    { question: true },
  ];
  for (const extra of kept) expect(idle({ ...base, ...extra }, at)).toBe(false);
  expect(idle({ ...base, retry: { state: 'idle', count: 0, at: 0 } }, at)).toBe(true);
  expect(settled({ ...base, items: [{ state: 'awaiting_owner' }] as Task['items'] }, at)).toBe(false);
  expect(settled({ ...base, items: [{ state: 'sent' }] as Task['items'] }, at)).toBe(true);
});

test('a start keeps the live tasks and reads a settled one when it is asked for', () => {
  finished('1.1');
  store.newTask('C1', '2.1', 'T2', 'Live', 'f2', '2.1', null, ROUTE);
  expect(restart()).toEqual(['C1:2.1']);
  const read = store.taskOf('C1:1.1');
  expect(read?.title).toBe('Chat 1.1');
  expect(read?.thread).toBe('T1.1');
  expect(inMemory()).toEqual(['C1:1.1', 'C1:2.1']);
  expect(store.taskOf('C1:9.9')).toBeUndefined();
  expect(store.taskOf('')).toBeUndefined();
});

test('a task that changed after it was read is saved', () => {
  finished('1.1');
  restart();
  const read = store.taskOf('C1:1.1');
  if (!read) throw new Error('no task');
  read.title = 'Renamed';
  store.save();
  expect(restart()).toEqual([]);
  expect(store.taskOf('C1:1.1')?.title).toBe('Renamed');
});

test('a task deleted in memory is not read back, and its row goes', () => {
  finished('1.1');
  restart();
  expect(store.taskOf('C1:1.1')).toBeDefined();
  delete store.state.tasks['C1:1.1'];
  expect(store.taskOf('C1:1.1')).toBeUndefined();
  store.save();
  expect(store.taskOf('C1:1.1')).toBeUndefined();
  expect(restart()).toEqual([]);
});

test('a settled task nothing asks for is dropped after a while, and read again if asked', () => {
  finished('1.1');
  finished('2.1');
  restart();
  store.taskOf('C1:1.1');
  store.taskOf('C1:2.1');
  store.save();
  expect(inMemory()).toEqual(['C1:1.1', 'C1:2.1']);
  setSystemTime(new Date(Date.now() + 25 * MINUTE_MS));
  store.taskOf('C1:2.1'); // asked for again
  setSystemTime(new Date(Date.now() + 6 * MINUTE_MS));
  store.save();
  expect(inMemory()).toEqual(['C1:2.1']);
  expect(store.taskOf('C1:1.1')?.title).toBe('Chat 1.1');
});

test('a change made since the last save is never dropped with its task', () => {
  finished('1.1');
  restart();
  const read = store.taskOf('C1:1.1');
  if (!read) throw new Error('no task');
  setSystemTime(new Date(Date.now() + 31 * MINUTE_MS));
  read.title = 'Edited late';
  store.save();
  expect(inMemory()).toEqual(['C1:1.1']);
  expect(restart()).toEqual([]);
  expect(store.taskOf('C1:1.1')?.title).toBe('Edited late');
});

test('a task with an item waiting on the owner, or a case, stays in memory', () => {
  const waiting = finished('1.1');
  ledger.add(waiting, 'message', 'awaiting_owner', { md: 'Send this?' });
  store.save();
  finished('2.1', {
    case: {
      head: 'errand',
      mode: 'private',
      private: { ch: 'D1', ts: '1.1' },
      copy: { ch: 'D1', ts: '2.2' },
    },
  });
  expect(restart()).toEqual(['C1:1.1', 'C1:2.1']);
});

test('a task the owner reads in a DM thread (owner_dm), a case, or one that moved is never settled out of memory', () => {
  finished('1.1', { owner_dm: '9.1' });
  finished('2.1', { moved: true });
  finished('3.1', {
    case: { head: 'own', mode: 'private', private: { ch: 'D1', ts: '3.2' }, copy: { ch: 'D1', ts: '3.3' } },
  });
  finished('4.1'); // nothing watches it
  expect(restart()).toEqual(['C1:1.1', 'C1:2.1', 'C1:3.1']);
  // however long they sit untouched, a save never drops them; the one nothing watches is read when asked and dropped after
  expect(store.taskOf('C1:4.1')?.title).toBe('Chat 4.1');
  setSystemTime(new Date(Date.now() + 6 * 60 * MINUTE_MS));
  store.save();
  expect(inMemory()).toEqual(['C1:1.1', 'C1:2.1', 'C1:3.1']);
  expect(store.taskOf('C1:4.1')?.title).toBe('Chat 4.1');
});

const REVIEW = (n: number) => ({ id: 'example-org/app#7', repo: 'example-org/app', number: 7, head: `h${n}` });

test('the newest review of a pull request is found among the tasks in memory and in the store', () => {
  finished('1.1', { key: 'C1:1.1:a', review: REVIEW(1) });
  finished('1.1', { key: 'C1:1.1:b', review: REVIEW(2), start: stamp(Date.now() - 4 * DAY_MS), ended: old() });
  finished('3.1', { review: { ...REVIEW(3), id: 'example-org/app#8' } });
  expect(restart()).toEqual([]);
  const newest = store.newestReviews(['example-org/app#7', 'example-org/app#8', 'example-org/app#9']);
  expect([...newest.keys()].sort()).toEqual(['example-org/app#7', 'example-org/app#8']);
  expect(newest.get('example-org/app#7')?.[0]).toBe('C1:1.1:b');
  expect(inMemory()).toEqual(['C1:1.1:b', 'C1:3.1']);
  // a newer one in memory wins over an older one in the store
  const lately = store.newTask('C1', '5.1', 'T5', 'Review', 'f5', '5.1', null, ROUTE, {
    key: 'C1:5.1:c',
    review: REVIEW(4),
  });
  expect(store.newestReviews(['example-org/app#7']).get('example-org/app#7')?.[1]).toBe(lately);
});

test('the tasks of a thread, whatever their age, are found', () => {
  finished('1.1', { key: 'C1:1.1:a', review: REVIEW(1) });
  store.newTask('C1', '1.1', 'T9', 'Live', 'f9', '1.1', null, ROUTE, { key: 'C1:1.1:b', review: REVIEW(2) });
  store.newTask('C1', '2.1', 'T2', 'Elsewhere', 'f2', '2.1', null, ROUTE);
  store.reload();
  expect(
    store
      .tasksIn('C1', '1.1')
      .map((t) => t.title)
      .sort(),
  ).toEqual(['Chat 1.1', 'Live']);
  expect(store.tasksIn('C1', '8.8')).toEqual([]);
});

test('a reply to an old message is linked to the task that sent it', () => {
  const t = finished('1.1');
  ledger.add(t, 'message', 'sent', { post: { to: ['U_PERSON'] }, msgs: [['D1', '55.5']] });
  store.save();
  expect(restart()).toEqual([]);
  const msg = {
    channel: 'D1',
    ts: '56.6',
    thread: '55.5',
    user: 'U_PERSON',
    text: 'thanks',
    raw_text: 'thanks',
    files: [],
    mentioned: false,
    dm: true,
    bot: false,
    native: null,
  };
  const back = posts.repliedTo(msg, true);
  expect(back && 'task' in back ? back.task.title : undefined).toBe('Chat 1.1');
  expect(posts.repliedTo({ ...msg, thread: '55.6' }, true)).toBeUndefined();
});

test('a window that reaches past the follow window reads the settled tasks without keeping them', () => {
  finished('1.1');
  store.newTask('C1', '2.1', 'T2', 'Live', 'f2', '2.1', null, ROUTE);
  store.reload();
  const week = store.tasksSince(Date.now() - 7 * DAY_MS);
  expect(week.map((t) => t.title).sort()).toEqual(['Chat 1.1', 'Live']);
  expect(inMemory()).toEqual(['C1:2.1']);
  const recent = store.tasksSince(Date.now() - 2 * DAY_MS);
  expect(recent.map((t) => t.title)).toEqual(['Live']);
});
