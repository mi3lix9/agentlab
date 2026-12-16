// The one place that says where a message goes for an audience: the owner's is always their own chat (the case's private
// thread, their DM, or the task's own thread in their DM), the asker's is the thread the turn is answered in or their
// DM, and a thread's is the thread the turn is answered in. Whatever it answers, the send layer takes it.
import { fresh, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { aimAt, chat, refusal, useSlack } from '#backend/src/features/channels/index.ts';
import { conversations } from '#backend/src/features/conversations/index.ts';
import { machine, newTask, type Task } from '#backend/src/features/tasks/index.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

function made(channel: string, ts: string, who: string | null): Task {
  const t = newTask(channel, ts, 'T1', 'gifts', `${channel}-${ts}`, ts, null, ROUTE, { party: machine.partyOf(who) });
  machine.beginTurn(t, who ? 'colleague' : 'owner', 'thread');
  return t;
}

test("the owner's audience is their DM or the case's private thread, for every shape of conversation", async () => {
  const shapes = [
    made('C_TECH', '300.1', null),
    made('C_TECH', '300.2', 'U_ALEX'),
    made('D_U_ALEX', '300.3', 'U_ALEX'),
  ];
  const withCase = made('C_TECH', '300.4', 'U_ALEX');
  machine.openCase(withCase, 'own', { ch: 'D_OWNER', ts: '901.1' }, { ch: 'D_OWNER', ts: '900.1' }, 'private');
  for (const t of [...shapes, withCase]) {
    const to = await conversations.aim(t, 'owner');
    expect(to.audience).toBe('owner');
    expect(to.channel).toBe('D_OWNER');
    expect(await refusal(to)).toBe('');
  }
  expect((await conversations.aim(withCase, 'owner')).thread).toBe('901.1');
});

test("the owner's audience with no conversation is their DM, or where they wrote when that is their own chat", async () => {
  expect(await conversations.aim(null, 'owner')).toEqual({ channel: 'D_OWNER', thread: null, audience: 'owner' });
  expect(await conversations.aim(null, 'owner', { here: ['C_TECH', '1.1'] })).toMatchObject({ channel: 'D_OWNER' });
  expect(await conversations.aim(null, 'owner', { here: ['D_OWNER', '1.1'] })).toEqual({
    channel: 'D_OWNER',
    thread: '1.1',
    audience: 'owner',
  });
});

test("an asker's audience is the person's own DM when it asks for one, and the thread of the turn otherwise", async () => {
  expect(await conversations.aim(null, 'asker', { person: 'U_ALEX', dm: true })).toEqual({
    channel: await chat.openDm('U_ALEX'),
    thread: null,
    audience: 'asker',
    person: 'U_ALEX',
  });
  const t = made('C_TECH', '300.5', 'U_ALEX');
  chat.heard('C_TECH', '300.5', '300.5', 'U_ALEX');
  const to = await conversations.aim(t, 'asker');
  expect(to).toMatchObject({ channel: 'C_TECH', thread: '300.5', audience: 'asker', person: 'U_ALEX' });
  expect(await refusal(to)).toBe('');
  const other = await conversations.aim(t, 'asker', { person: 'U_SAM' });
  expect(await refusal(other)).toContain('read by others');
});

test("a thread's audience is the thread of the turn, fit for whoever reads it", async () => {
  const t = made('C_TECH', '300.6', 'U_ALEX');
  const to = await conversations.aim(t, 'thread');
  expect(to).toEqual({ channel: 'C_TECH', thread: '300.6', audience: 'thread' });
  expect(await refusal(to)).toBe('');
});

test("an asker's message in a colleague's thread the owner never wrote in is refused: the resolver asserts nobody is in it", async () => {
  const t = made('C_TECH', '300.7', 'U_ALEX'); // Alex's task; nothing was heard in the thread
  expect(await refusal(await conversations.aim(t, 'asker', { person: 'U_OWNER' }))).toContain('read by others');
  expect(await refusal(await conversations.aim(t, 'asker'))).toContain('read by others'); // not even Alex: not heard yet
  chat.heard('C_TECH', '300.7', '300.7', 'U_ALEX'); // the listener hears Alex's message
  expect(await refusal(await conversations.aim(t, 'asker'))).toBe('');
});

test('a place a message names is aimed as it is, and the owner chat without a conversation needs no await', async () => {
  expect(aimAt('C_TECH', '1.1', 'owner')).toEqual({ channel: 'C_TECH', thread: '1.1', audience: 'owner' });
  expect(aimAt('D_U_ALEX', null, 'asker', 'U_ALEX')).toEqual({
    channel: 'D_U_ALEX',
    thread: null,
    audience: 'asker',
    person: 'U_ALEX',
  });
  expect(await refusal(aimAt('C_TECH', '1.1', 'owner'))).toContain('for the owner alone'); // the gate still checks it
  expect(conversations.ownerAim({ app: 'slack' })).toEqual({ channel: 'D_OWNER', thread: null, audience: 'owner' });
  expect(conversations.ownerAim({ here: ['C_TECH', '1.1'] })).toMatchObject({ channel: 'D_OWNER', thread: null });
});

test('a message for the asker or the thread needs the conversation it is for', async () => {
  const error = await conversations.aim(null as never, 'thread').catch((e: unknown) => e);
  expect(String(error)).toContain('needs the conversation');
});
