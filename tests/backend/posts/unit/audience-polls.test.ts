// A change to a poll is told to the owner alone, wherever the task that asked for it runs: a colleague's thread never
// reads "that poll is already closed" or the closing time of a poll the owner changes. The poll itself and its closing
// message are Leafy's own words to the channel it was asked in.
import { bot, fresh, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { polls } from '#backend/src/features/posts/index.ts';
import { keyOf, machine, newTask, state, type Poll, type Task } from '#backend/src/features/tasks/index.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

function aTask(channel: string, who: string | null): Task {
  const t = newTask(channel, '400.1', 'T1', 'poll', `${channel}-400.1`, '400.1', null, ROUTE, {
    party: machine.partyOf(who),
  });
  machine.beginTurn(t, who ? 'colleague' : 'owner', 'thread');
  return t;
}

function aPoll(task: Task, over: Partial<Poll> = {}): Poll {
  const poll: Poll = {
    id: 'p1',
    channel: 'C_TECH',
    text: 'Lunch?',
    question: 'Lunch?',
    options: ['Pizza', 'Soup'],
    closes: Date.now() + 3_600_000,
    votes: {},
    state: 'open',
    task: keyOf(task),
    ts: '1.0',
    ...over,
  };
  state.polls[poll.id] = poll;
  return poll;
}

const where = () => bot.messages.map((m) => String(m['channel']));

test.each([
  ['an owner task in a channel thread', () => aTask('C_TECH', null)],
  ["a colleague's task in a channel thread", () => aTask('C_TECH', 'U_ALEX')],
  ["a colleague's task in their own DM", () => aTask('D_U_ALEX', 'U_ALEX')],
])('a warning about a poll asked for from %s goes to the owner alone', async (_, make) => {
  const t = make();
  aPoll(t, { state: 'closed' });
  expect(await polls.change({ poll: 'p1', closes: 5 }, t)).toBe('that poll is already closed');
  expect(where().length).toBeGreaterThan(0);
  expect(where().every((c) => c === 'D_OWNER')).toBe(true);
});

test('a closing time in the past is told to the owner alone, and the poll stays open', async () => {
  const t = aTask('C_TECH', 'U_ALEX');
  aPoll(t);
  expect(await polls.change({ poll: 'p1', closes: 1000 }, t)).toBe('the new closing time must be in the future');
  expect(where().every((c) => c === 'D_OWNER')).toBe(true);
  expect(state.polls['p1']?.state).toBe('open');
});

test("closing a poll says so in the poll's own thread and tells the owner, not the task's thread, that it closed", async () => {
  const t = aTask('C_TECH', 'U_ALEX');
  const poll = aPoll(t);
  await polls.close(poll, 'U_OWNER');
  expect(bot.messages.some((m) => m['channel'] === 'C_TECH' && m['thread_ts'] === '1.0')).toBe(true);
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH' && m['thread_ts'] === '400.1')).toEqual([]);
});
