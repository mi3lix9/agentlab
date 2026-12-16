// A head follows its conversation's phase for every kind, and each write to it waits for the one before: the card an
// errand opened with says the same things at every phase, a quiet chat's head follows too, an ending is never overwritten.
import { bot, fresh } from '#tests/backend/support/companion/harness.ts';
import { beforeEach, expect, mock, test } from 'bun:test';
import { VACATION_TEAM_VIA } from '@agentlab/core/vacation-rules';
import { conversations } from '#backend/src/features/conversations/index.ts';
import { newTask, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { errand } from '#tests/backend/support/companion/helpers-decisions.ts';
import { ROUTE } from '#tests/backend/support/companion/env.ts';

beforeEach(async () => {
  mock.restore();
  await fresh();
});

const lastUpdate = (): string => JSON.stringify(bot.updates.at(-1));

test('an errand card keeps its topic at a phase change', async () => {
  const { task } = await errand();
  task.what = 'the March invoices';
  await conversations.update(task);
  expect(lastUpdate()).toContain('DMed you: the March invoices');
});

test('a pause says why it is paused, never the usage limit when the cause is another', async () => {
  const { task } = await errand();
  Object.assign(task, { phase: 'paused', paused: { at: 1, resumes_at: null, run: null, why: 'signin' } });
  await conversations.update(task);
  expect(lastUpdate()).toContain('Paused until the agent is signed in');
  expect(lastUpdate()).not.toContain('usage limit');
});

test('a card with no turn running has no Stop button', async () => {
  const { task } = await errand();
  task.thread = '';
  await conversations.update(task);
  expect(lastUpdate()).not.toContain('errand_stop');
  task.thread = 'T1';
  await conversations.update(task);
  expect(lastUpdate()).toContain('errand_stop');
});

test('a phase change that is still on its way never lands after the ending', async () => {
  const { task } = await errand();
  void conversations.update(task); // the phase change, not waited for
  await conversations.closeErrand(task, { to: 'Alex' }, 'sent');
  await conversations.update(task); // and one that comes after
  const writes = bot.updates.map((u) => JSON.stringify(u));
  expect(writes.at(-1)).toContain('Sent to Alex');
  expect(writes.filter((w) => w.includes('Answered at'))).toEqual([]);
});

test('a team look whose head has opened follows its phase', async () => {
  await errand(); // the known names the harness needs
  const task = newTask('D_OWNER', '', 'T2', 'Look at the team', 'req-2', '', null, ROUTE, {
    audit: tasks.audit('owner', VACATION_TEAM_VIA),
  });
  await conversations.openQuiet(task);
  expect(task.thread_ts).not.toBe('');
  Object.assign(task, { phase: 'nothing_to_do' });
  await conversations.update(task);
  expect(lastUpdate()).toContain('Nothing to do');
});
