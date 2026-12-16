// A turn whose T3 run failed because the agent's model login expired waits for sign-in instead of failing, and goes on
// once the login is written again or the owner continues the chat in T3.
import { bot, fresh, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { publish } from '#backend/src/features/companions/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { machine, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { aTask, agentSends, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const FAILED_AT = '2026-11-16T20:00:00.000Z';

// The error turn item T3 writes when Claude's login reached its time limit.
const EXPIRED = JSON.stringify({
  type: 'error',
  title: 'Provider error',
  failure: {
    class: 'provider_error',
    message:
      "Claude could not authenticate. For subscription login, run `claude auth login` on this environment's machine, then start a new thread.",
    code: 'api_error',
    retryable: null,
  },
});

function turn(status: string, done = FAILED_AT, running = false, error = ''): void {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(status, null, { last_done: done, running, error }));
}

// A chat whose last run failed on the expired login; -> what was sent to it.
function expired(): string[] {
  t3Quiet();
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  turn('failed', FAILED_AT, false, EXPIRED);
  return sent;
}

function loginWritten(at: number | null): void {
  spyOn(t3, 'loginChangedAt').mockResolvedValue(at);
}

test('an expired sign-in waits instead of failing and goes on once the login is written again', async () => {
  const sent = expired();
  loginWritten(1000); // written long before the failure
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(t.paused?.why).toBe('signin');
  expect(bot.text()).toContain("Waiting for you to sign in again; I'll carry on then.");
  expect(bot.text()).not.toContain('failed');
  const card = publish.card('k', t);
  expect([card.status, card.waiting, card.outcome]).toEqual(['paused', 'signin', 'Waiting for you to sign in again']);

  await tasks.tick(t); // the login is as it was: it waits
  expect(sent).toEqual([]);
  expect(machine.running(t)).toBe(true);

  loginWritten(Date.now() + 5 * SECOND_MS); // the owner signed in again
  await tasks.tick(t);
  expect(sent).toEqual([briefs.resume('signin')]);
  await tasks.tick(t); // said once, not every pass
  expect(sent).toHaveLength(1);

  turn('failed', FAILED_AT, true); // the chat runs again
  await tasks.tick(t);
  expect('paused' in t).toBe(false);
  expect(publish.card('k', t).status).toBe('working');

  turn('completed', '2026-11-16T21:00:00.000Z');
  t.latest = 'The queue is empty.';
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'The queue is empty.' }]);
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
});

test('the owner continuing the chat in T3 ends the wait and the turn finishes as usual', async () => {
  const sent = expired();
  loginWritten(null); // the agent can't say: it only waits
  const t = aTask();
  await tasks.tick(t);
  expect(t.paused?.why).toBe('signin');
  turn('completed', '2026-11-16T21:00:00.000Z'); // the owner's "continue" in T3 ran and finished
  t.latest = 'Done after all.';
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'Done after all.' }]);
  await tasks.tick(t);
  expect(sent).toEqual([]);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
  expect(bot.text()).toContain('Done after all.');
});

test('a sign-in that never comes ends the turn as failed after a day', async () => {
  expired();
  loginWritten(null);
  const t = aTask();
  await tasks.tick(t);
  if (!t.paused) throw new Error('not waiting');
  t.paused.at -= tasks.SIGNIN_LIMIT_MS - MINUTE_MS;
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  t.paused.at -= 2 * MINUTE_MS;
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('failed');
});

test('a busy model is still retried, never held for sign-in', async () => {
  const sent = expired();
  turn('failed', FAILED_AT, false, '{"failure":{"message":"Overloaded (529)"}}');
  const t = aTask();
  await tasks.tick(t);
  expect(t.paused).toBeUndefined();
  expect(t.retry?.state).toBe('waiting');
  expect(sent).toEqual([]);
});
