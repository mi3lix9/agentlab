// A message to a channel can reply inside a thread there: named by a message link or by the thread's ts, the root of
// the thread when the link is a reply, the channel taken from the link when "to" is left out; anything else is refused.
import { bot, click, fresh, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { ledger, machine, newTask, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends } from '#tests/backend/support/companion/helpers-tasks.ts';

const ROOT = '1700000001.000100';
const REPLY = '1700000002.000200';
const LINK = 'https://x.slack.com/archives/C_RANDOM/p1700000001000100';
const REPLY_LINK = `https://x.slack.com/archives/C_RANDOM/p1700000002000200?thread_ts=${ROOT}&cid=C_RANDOM`;

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  // #random has a thread of a teammate's: a root and a reply (Slack answers a reply's ts with its whole thread)
  const thread = bot.thread('C_RANDOM', ROOT);
  thread.push({ ts: ROOT, thread_ts: ROOT, user: 'U_ALEX', text: 'anyone seen the logo?' });
  thread.push({ ts: REPLY, thread_ts: ROOT, user: 'U_ALI', text: 'not yet' });
  bot.threads.set(`C_RANDOM ${REPLY}`, thread);
});
afterEach(() => {
  mock.restore();
});

// The owner's own task in their DM; review is off, so what it posts goes at once.
function ownerTask(preview = false): Task {
  const t = newTask('D_OWNER', '700.1', 'T1', 'access', 'D_OWNER-700.1', '700.1', null, ROUTE, {
    party: machine.partyOf(null),
  });
  machine.beginTurn(t, 'owner', 'thread');
  if (!preview) t.preview = false;
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

const last = (t: Task) => ledger.items(t).at(-1);
const posted = (): Json[] => bot.messages.filter((m) => m['channel'] === 'C_RANDOM');

test('a reply by link goes into that thread, and the receipt says so', async () => {
  const t = ownerTask();
  await agentSends(t, [{ type: 'message', to: '#random', thread: LINK, text: 'It is on the shared drive' }]);
  expect(last(t)?.state).toBe('sent');
  expect(posted().map((m) => [m['thread_ts'], m['text']])).toEqual([[ROOT, 'It is on the shared drive']]);
  expect(last(t)?.note).toContain('a thread in #random');
  expect(last(t)?.where).toBe('in a thread in #random');
});

test('a reply by ts goes into that thread', async () => {
  const t = ownerTask();
  await agentSends(t, [{ type: 'message', to: '#random', thread: ROOT, text: 'Found it' }]);
  expect(last(t)?.state).toBe('sent');
  expect(posted().map((m) => m['thread_ts'])).toEqual([ROOT]);
});

test("a link to a reply posts in that reply's thread, never a new thread under the reply", async () => {
  const t = ownerTask();
  await agentSends(t, [{ type: 'message', to: '#random', thread: REPLY_LINK, text: 'Same here' }]);
  expect(last(t)?.state).toBe('sent');
  expect(posted().map((m) => m['thread_ts'])).toEqual([ROOT]);
});

test("a ts of a reply is taken to its thread's root", async () => {
  const t = ownerTask();
  await agentSends(t, [{ type: 'message', to: '#random', thread: REPLY, text: 'Same here' }]);
  expect(last(t)?.state).toBe('sent');
  expect(posted().map((m) => m['thread_ts'])).toEqual([ROOT]);
});

test('with "to" left out the channel is the link\'s', async () => {
  const t = ownerTask();
  await agentSends(t, [{ type: 'message', thread: LINK, text: 'Found it' }]);
  expect(last(t)?.state).toBe('sent');
  expect(posted().map((m) => [m['thread_ts'], m['text']])).toEqual([[ROOT, 'Found it']]);
});

test('the link may be wrapped as Slack writes it', async () => {
  const t = ownerTask();
  await agentSends(t, [{ type: 'message', thread: `<${LINK}|that message>`, text: 'Found it' }]);
  expect(posted().map((m) => m['thread_ts'])).toEqual([ROOT]);
});

test('a reply in a thread is previewed for the owner like any post elsewhere, and edited by its id', async () => {
  const t = ownerTask(true);
  await agentSends(t, [{ type: 'message', to: '#random', thread: LINK, text: 'Found it' }]);
  expect(posted()).toEqual([]);
  expect(JSON.stringify(bot.messages.at(-1))).toContain('a thread in');
  await click('post_send');
  const sent = last(t);
  expect(sent?.state).toBe('sent');
  const [channel, ts] = (sent?.msgs ?? [])[0] ?? ['', ''];
  expect(posted().map((m) => m['thread_ts'])).toEqual([ROOT]);
  await agentSends(t, [{ type: 'edit', id: sent?.id, text: 'Found it, on the drive' }]);
  await click('post_send');
  const edited = bot.updates.find((u) => u['channel'] === 'C_RANDOM');
  expect([edited?.['channel'], edited?.['ts']]).toEqual([channel, ts]);
  expect(JSON.stringify(edited)).toContain('on the drive');
});

test("a colleague's reply in a thread waits for the owner's OK", async () => {
  const t = newTask('C_TECH', '300.1', 'T1', 'logo', 'C_TECH-300.1', '300.1', null, ROUTE, {
    party: machine.partyOf('U_ALEX'),
  });
  machine.openCase(t, 'own', { ch: 'D_OWNER', ts: '900.1' }, { ch: 'D_OWNER', ts: '899.1' });
  machine.beginTurn(t, 'colleague', 'thread');
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  await agentSends(t, [{ type: 'message', to: '#random', thread: LINK, text: 'Found it' }]);
  expect(last(t)?.state).toBe('awaiting_owner');
  expect(posted()).toEqual([]);
});

const refusals: [string, Json, string][] = [
  [
    'a link of another workspace',
    { thread: 'https://other.slack.com/archives/C_RANDOM/p1700000001000100', text: 'x' },
    'not a link to a message in a chat app',
  ],
  ['a link of no app', { to: '#random', thread: 'https://example.com/a/b', text: 'x' }, 'not a link to a message'],
  [
    'a link to a message in a DM',
    { thread: 'https://x.slack.com/archives/D_OWNER/p1700000001000100', text: 'x' },
    'not a message in a channel',
  ],
  [
    'a link to a channel it is not in',
    { thread: 'https://x.slack.com/archives/C_ELSEWHERE/p1700000001000100', text: 'x' },
    'I am not in',
  ],
  [
    'a link to a message that is not there',
    { thread: 'https://x.slack.com/archives/C_RANDOM/p1700000009000900', text: 'x' },
    'no message of',
  ],
  ['a ts that is not there', { to: '#random', thread: '1700000009.000900', text: 'x' }, 'no message of'],
  ['a ts without a channel', { thread: ROOT, text: 'x' }, '"thread" goes only with a channel'],
  ['a ts to a person', { to: 'Alex', thread: ROOT, text: 'x' }, '"thread" goes only with a channel'],
  ['a link in another channel than "to"', { to: '#ask-tech', thread: LINK, text: 'x' }, 'another channel than "to"'],
  [
    'a poll',
    {
      to: '#random',
      thread: LINK,
      text: 'x',
      poll: { question: 'q', options: ['a', 'b'], closes: new Date(Date.now() + 86_400_000).toISOString() },
    },
    "a poll can't go in a thread",
  ],
];

test.each(refusals)('%s is refused with its reason, and nothing is posted', async (_name, item, why) => {
  const t = ownerTask();
  await agentSends(t, [{ type: 'message', ...item }]);
  expect(last(t)?.state).toBe('refused');
  expect(last(t)?.note).toContain(why);
  expect(posted()).toEqual([]);
});
