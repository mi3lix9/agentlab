// A task's thinking line is posted once: ticks and a case's new turn that race on a task with no line share one post.
import { bot, fresh, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { chat } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import * as cases from '#backend/src/features/cases/utils/cases.ts';
import { machine, tasking as tasks, type Task } from '#backend/src/features/tasks/index.ts';
import { aTask, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

const CASE: Task['case'] = {
  head: 'card',
  mode: 'private',
  copy: { ch: 'D_OWNER', ts: '5.0' },
  private: { ch: 'D_OWNER', ts: '6.0' },
};

beforeEach(async () => {
  await fresh();
  tasks.resetPosting();
  t3Quiet();
  spyOn(t3, 'snapshot').mockImplementation(snapshot(null, null, { running: true }));
  spyOn(t3, 'send').mockResolvedValue({ ok: true });
});

afterEach(() => {
  tasks.resetPosting();
  mock.restore();
});

// Every post of the thinking line, each answering only when `release` is called (a slow chat app).
function slowPosts(): { posted: string[]; release: () => void } {
  const posted: string[] = [];
  const waiting: (() => void)[] = [];
  spyOn(chat, 'noteOnly').mockImplementation((_ch, _thread, line) => {
    if (line !== tasks.THINKING) return Promise.resolve(null);
    posted.push(line);
    const n = posted.length;
    return new Promise((resolve) => {
      waiting.push(() => {
        resolve(`line${n}`);
      });
    });
  });
  return {
    posted,
    release: () => {
      for (const go of waiting) go();
    },
  };
}

const flush = () => Bun.sleep(10);

test('two ticks racing on a working task with no line post one line', async () => {
  const slow = slowPosts();
  const task = aTask({ extra: { line: null } });
  const both = Promise.all([tasks.tick(task), tasks.tick(task)]);
  await flush();
  slow.release();
  await both;
  expect(slow.posted).toHaveLength(1);
  expect(task.line?.ts).toBe('line1');
});

test("a case's new turn racing a tick posts one line", async () => {
  const slow = slowPosts();
  const task = aTask({ running: false, case: CASE, extra: { line: null } });
  const asked = cases.ask(task, 'and the totals?', null, '6.5');
  await flush();
  expect(machine.running(task)).toBe(true);
  expect(slow.posted).toHaveLength(1); // the new turn's line is on its way
  const ticked = tasks.tick(task);
  await flush();
  slow.release();
  await Promise.all([asked, ticked]);
  expect(slow.posted).toHaveLength(1);
  expect(task.line?.ts).toBe('line1');
});

test('a new turn while the old line is still up reuses it', async () => {
  const slow = slowPosts();
  const task = aTask({ running: false, case: CASE, extra: { line: { ch: 'D_OWNER', ts: 'old', since: 0 } } });
  await cases.ask(task, 'and the totals?', null, '6.5');
  expect(slow.posted).toEqual([]);
  expect(task.line?.ts).toBe('old');
  expect(JSON.stringify(bot.updates)).toContain('thinking');
});
