// A chat stopped by a usage limit: the agent judges it (its snapshot's `limit`, read by tests/t3's limits), the companion
// waits for T3 to resume it and watches the lines it left.
import { bot, fresh, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { epochMs, stamp } from '@agentlab/t3/db';
import { HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { publish } from '#backend/src/features/companions/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { machine, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { say } from '@agentlab/platform/chat/when';
import { aTask, agentSends, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const IN_AN_HOUR = Date.now() + HOUR_MS;

type Limit = [boolean, number | null];

function turn(status: string, done = '2026-11-16T20:00:00.000Z', running = false, limit: Limit = [false, null]): void {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(status, null, { last_done: done, running, limit }));
}

// A chat stopped by a usage limit that resets `resets` (null: nothing says); -> what was sent to it.
function limited(resets: number | null = IN_AN_HOUR): string[] {
  t3Quiet();
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  turn('failed', undefined, false, [true, resets]);
  return sent;
}

test('a usage limit pauses until T3 resumes, then finishes without a failure', async () => {
  const sent = limited();
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(t.paused?.resumes_at).toBe(IN_AN_HOUR);
  expect(sent).toEqual([]);
  expect(t.retry?.state ?? 'idle').toBe('idle');
  expect(bot.text()).toContain(`Out of usage until ${say(t.paused?.resumes_at ?? 0, 'near')}; I'll answer then.`);
  expect(bot.text()).not.toContain('failed');
  const card = publish.card('k', t);
  expect<unknown[]>([card.status, card.phase]).toEqual(['paused', 'paused']);

  await tasks.tick(t); // still the same failed run: waits
  expect(machine.running(t)).toBe(true);
  expect(sent).toEqual([]);

  turn('failed', undefined, true, [true, IN_AN_HOUR]); // T3's continuation run
  await tasks.tick(t);
  expect('paused' in t).toBe(false);
  expect(publish.card('k', t).status).toBe('working');

  turn('completed', '2026-11-16T23:00:00.000Z');
  t.latest = 'The queue is empty.';
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'The queue is empty.' }]);
  await tasks.tick(t);
  expect(machine.running(t)).toBe(false);
  expect(machine.outcome(t)).toBe('answered');
  expect(sent).toEqual([]);
});

test('the companion only waits and ends the turn if nothing starts the chat again', async () => {
  const sent = limited();
  const t = aTask();
  await tasks.tick(t);
  if (!t.paused) throw new Error('not paused');
  t.paused.at -= 2 * HOUR_MS; // paused long ago, for a reset that has passed since
  t.paused.resumes_at = epochMs(stamp()) - 14 * MINUTE_MS;
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true); // within the 15 minutes the agent's resumer gets
  t.paused.resumes_at -= 2 * MINUTE_MS;
  await tasks.tick(t);
  expect(sent).toEqual([]); // the resumer says "continue", never the companion
  expect(machine.running(t)).toBe(false);
});

test('a wait whose chat the owner settled ends cancelled, its line saying so instead of a resume time', async () => {
  const sent = limited();
  const t = aTask();
  await tasks.tick(t);
  expect(bot.text()).toContain('Out of usage until');
  const closed = spyOn(t3, 'pauseClosed').mockResolvedValue('marked settled in T3');
  await tasks.tick(t);
  expect(closed).toHaveBeenCalledWith(t.thread);
  expect([machine.running(t), machine.outcome(t), 'paused' in t]).toEqual([false, 'stopped', false]);
  expect(t.pause_closed).toBe('marked settled in T3');
  expect(publish.card('k', t).status).not.toBe('paused');
  expect(bot.text()).toContain('cancelled: marked settled in T3');
  expect(sent).toEqual([]); // nothing said to the chat
});

test('a limit with no reset time pauses for the longest window', async () => {
  limited(null);
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(t.paused?.resumes_at ?? null).toBeNull();
  expect(bot.text()).toContain("Out of usage until the limit resets; I'll answer then.");
});

test('a pool limit pauses until its reset', async () => {
  const stopped = epochMs('2026-11-16T20:00:00.000Z');
  limited(stopped + 2 * HOUR_MS + 37 * MINUTE_MS);
  const t = aTask();
  await tasks.tick(t);
  expect(machine.running(t)).toBe(true);
  expect(t.paused?.resumes_at).toBe(stopped + 2 * HOUR_MS + 37 * MINUTE_MS);
});

// A running turn whose line was posted long ago and never changed since.
function stale(o: Parameters<typeof aTask>[0] = {}): ReturnType<typeof aTask> {
  t3Quiet();
  const t = aTask(o);
  if (t.line) t.line.since = Date.now() - tasks.LINE_STALE_MS - MINUTE_MS;
  return t;
}

function lastLine(): string {
  return JSON.stringify(bot.updates.at(-1) ?? {});
}

test('a stale line held by the usage limit says when the agent answers', async () => {
  const t = stale();
  machine.pause(t, Date.now(), IN_AN_HOUR, 'r1');
  await tasks.watchLine(t, Date.now());
  expect(lastLine()).toContain(`Out of usage until ${say(IN_AN_HOUR, 'near')}; I'll answer then.`);
  const edits = bot.updates.length;
  await tasks.watchLine(t, Date.now() + tasks.LINE_STALE_MS + SECOND_MS); // nothing new to say: no edit
  expect(bot.updates.length).toBe(edits);
});

test('a stale line of a chat not started yet, or of an agent that is down, says so', async () => {
  const t = stale({ extra: { thread: '' } });
  await tasks.watchLine(t, Date.now());
  expect(lastLine()).toContain('to start the chat; I keep trying.');
  const u = stale();
  spyOn(t3, 'agentUp').mockResolvedValue(false);
  await tasks.watchLine(u, Date.now());
  expect(lastLine()).toContain("isn't answering right now; I'll carry on once it is back.");
});

test('a line left at "thinking…" says the turn is still going; a line the pass keeps current is left alone', async () => {
  const t = stale();
  await tasks.watchLine(t, Date.now());
  expect(lastLine()).toContain('Still working on it (6 min so far).');
  const edits = bot.updates.length;
  const kept = stale();
  kept.last_status = ':seedling: Reading the logs';
  await tasks.watchLine(kept, Date.now());
  expect(bot.updates.length).toBe(edits);
  const recent = aTask();
  if (recent.line) recent.line.since = Date.now();
  await tasks.watchLine(recent, Date.now());
  expect(bot.updates.length).toBe(edits);
});
