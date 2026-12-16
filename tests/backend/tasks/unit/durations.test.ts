// How long a turn took, in the words of the thinking line, its closing and the status reply: real values in epoch ms.
import { bot, fresh, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { MINUTE_MS, SECOND_MS, stamp } from '@agentlab/platform/utils/time';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { tasking as tasks, type Task } from '#backend/src/features/tasks/index.ts';
import { aSnapshot, aTask, snapshot } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(async () => {
  await fresh();
  t3Quiet();
});
afterEach(() => {
  mock.restore();
});

function lastLine(): string {
  return JSON.stringify(bot.updates.at(-1) ?? {});
}

test('the closing line says "worked 68 s" for a 68 s turn, "worked 2 min" for 100 s and nothing for 30 s', async () => {
  for (const [ms, said] of [
    [68 * SECOND_MS, 'worked 68 s'],
    [100 * SECOND_MS, 'worked 2 min'],
    [12 * MINUTE_MS, 'worked 12 min'],
  ] as const) {
    const t = aTask();
    if (t.line) t.line.since = Date.now() - ms;
    await tasks.closeLine(t, 'replied');
    expect(lastLine()).toContain(said);
  }
  const quick = aTask();
  if (quick.line) quick.line.since = Date.now() - 30 * SECOND_MS;
  await tasks.closeLine(quick, 'replied');
  expect(lastLine()).not.toContain('worked');
});

test('the working line adds the time from a minute on', () => {
  const at = Date.now();
  const line = (ago: number): string => {
    const t = aTask({ extra: { burst_start: stamp(at - ago) } });
    return tasks.workingLine(t, aSnapshot(null), at);
  };
  expect(line(30 * SECOND_MS)).not.toContain('·');
  expect(line(68 * SECOND_MS)).toContain('68 s');
  expect(line(100 * SECOND_MS)).toContain('2 min');
  expect(line(7 * MINUTE_MS)).toContain('7 min');
});

test("the working line shows the agent's step only where the owner alone reads it", () => {
  const step = { latest: 'Reading the queue state.', seen: '2', step_from: '1' };
  const line = (extra: Partial<Task>, kind: 'owner' | 'colleague' = 'owner'): string =>
    tasks.workingLine(aTask({ kind, extra: { ...step, ...extra } }), aSnapshot(null), Date.now());
  expect(line({ channel: 'D9' })).toContain('Reading the queue state.'); // the owner's own DM
  expect(line({ channel: 'C9' })).not.toContain('Reading'); // a channel thread others read
  expect(line({ channel: 'D9' }, 'colleague')).not.toContain('Reading'); // a colleague's chat
});

const CASE: Task['case'] = {
  head: 'own',
  mode: 'private',
  copy: { ch: 'D_OWNER', ts: '61.0' },
  private: { ch: 'D_OWNER', ts: '61.1' },
};

// A colleague's private case starts its turn in their thread: the agent's words stay out of it, the owner's own
// private thread of the case has them.
test("in a private case the step and the latest words show in the owner's thread, never in the colleague's", async () => {
  const step = { latest: 'Reading the private brief.', seen: '2', step_from: '1' };
  const colleague = (): Task =>
    aTask({
      kind: 'colleague',
      who: 'U_ALEX',
      case: CASE,
      extra: { ...step, channel: 'D_U_ALEX', thread_ts: '60.1' },
    });
  const theirs = colleague();
  expect(tasks.workingLine(theirs, aSnapshot(null), Date.now())).not.toContain('private brief');
  spyOn(t3, 'snapshot').mockImplementation(snapshot(null));
  spyOn(t3, 'record').mockResolvedValue({ last_answer: 'Reading the private brief.' } as Awaited<
    ReturnType<typeof t3.record>
  >);
  await tasks.statusReply(theirs, '9.2', 'thread');
  expect(JSON.stringify(bot.messages.at(-1) ?? {})).not.toContain('private brief');
  bot.reset();
  const mine = colleague();
  if (mine.turn) mine.turn = { ...mine.turn, by: 'owner', place: 'case' };
  expect(tasks.workingLine(mine, aSnapshot(null), Date.now())).toContain('Reading the private brief.');
  await tasks.statusReply(mine, '9.3', 'case');
  expect(JSON.stringify(bot.messages.at(-1) ?? {})).toContain('Reading the private brief.');
});

test('the status reply says how long the turn has been open', async () => {
  const t = aTask();
  spyOn(t3, 'snapshot').mockImplementation(snapshot(null));
  spyOn(t3, 'record').mockResolvedValue({ open_since: stamp(Date.now() - 5 * MINUTE_MS) } as Awaited<
    ReturnType<typeof t3.record>
  >);
  await tasks.statusReply(t, '9.2', 'thread');
  expect(JSON.stringify(bot.messages.at(-1) ?? {})).toContain('Still working for 5 min.');
});

test("the status reply quotes the agent's last words only where the owner alone reads them", async () => {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(null));
  spyOn(t3, 'record').mockResolvedValue({ last_answer: 'Reading the private brief.' } as Awaited<
    ReturnType<typeof t3.record>
  >);
  await tasks.statusReply(aTask({ extra: { channel: 'D_OWNER' } }), '9.2', 'thread');
  expect(JSON.stringify(bot.messages.at(-1) ?? {})).toContain('Reading the private brief.');
  bot.reset();
  await tasks.statusReply(aTask({ extra: { channel: 'C9' } }), '9.2', 'thread');
  expect(JSON.stringify(bot.messages.at(-1) ?? {})).toContain('Still working');
  expect(JSON.stringify(bot.messages.at(-1) ?? {})).not.toContain('private brief');
});

test('the line a failed turn ends with says how long the turn took, from a minute on', async () => {
  const footer = async (ago: number): Promise<string> => {
    bot.reset();
    const t = aTask({ extra: { burst_start: stamp(Date.now() - ago) } });
    if (t.line) t.line.since = Date.now() - ago;
    spyOn(t3, 'snapshot').mockImplementation(snapshot('failed', 'The queue is empty.'));
    await tasks.tick(t);
    return bot.text();
  };
  const slow = await footer(100 * SECOND_MS);
  expect(slow).toContain('agent · platform · 2 min');
  expect(slow).toContain('worked 2 min');
  const quick = await footer(30 * SECOND_MS);
  expect(quick).toContain('agent · platform');
  expect(quick).not.toMatch(/\d+ (s|min)\b/);
});
