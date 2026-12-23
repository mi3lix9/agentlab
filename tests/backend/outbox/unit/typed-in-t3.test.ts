// A turn the owner typed in T3 is answered in T3: what others would read waits for the owner's yes in their private chat,
// unless the item quotes the words of theirs that ask for it. The companion may not have seen the turn yet (its record
// still says the chat app's last turn, ended), so T3 is asked who wrote last. The owner may have a sent message deleted.
import { bot, click, fresh, OWNER, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { useSlack } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { gate, outbox } from '#backend/src/features/outbox/index.ts';
import { decisions, ledger, machine, newTask, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends, aSnapshot, receipts } from '#tests/backend/support/companion/helpers-tasks.ts';

const ANSWER = 'The two counts differ by the 45 trees with no gift date.';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

function typed(words: string | null): void {
  spyOn(t3, 'snapshot').mockImplementation(() => Promise.resolve({ ...aSnapshot('completed'), typed: words }));
}

// The owner's own task in a channel's thread, whose last turn the companion knows of came from Slack and is over.
function afterASlackTurn(): Task {
  const t = newTask('C_TECH', '300.1', 'T1', 'counts', 'C_TECH-300.1', '300.1', null, ROUTE, {
    party: machine.partyOf(null),
  });
  machine.beginTurn(t, 'owner', 'thread');
  machine.endTurn(t, 'answered');
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

const last = (t: Task) => ledger.items(t).at(-1);
const inChannel = (): Json[] => bot.messages.filter((m) => m['channel'] === 'C_TECH');

test('a question typed in T3 the companion has not noticed: the answer never reaches the thread, its card is in the owner’s DM', async () => {
  const t = afterASlackTurn();
  typed('Find out why 686 came. You have the chat’s context.');
  const box = await agentSends(t, [{ type: 'message', to: 'thread', text: ANSWER }]);
  expect(last(t)?.state).toBe('awaiting_owner');
  expect(inChannel()).toEqual([]);
  const card = bot.messages.filter((m) => JSON.stringify(m).includes(ANSWER));
  expect(card.map((m) => m['channel'])).toEqual(['D_OWNER']);
  expect(JSON.stringify(receipts(box))).toContain('waits for their yes in their private chat');
  expect(decisions.waiting().map((d) => d.title)).toEqual(['Post this?']);
});

test('the owner posts it from the card, or not', async () => {
  const t = afterASlackTurn();
  typed('why 686?');
  await agentSends(t, [
    { type: 'message', to: 'thread', text: ANSWER },
    { type: 'message', to: 'thread', text: 'Another one.' },
  ]);
  const [first, second] = ledger.items(t).filter((i) => i.kind === 'message');
  await click('post_send', OWNER, 0);
  await click('post_skip', OWNER, -1);
  expect([first?.state, second?.state]).toEqual(['sent', 'rejected']);
  expect(inChannel().map((m) => [m['thread_ts'], m['text']])).toEqual([['300.1', ANSWER]]);
});

test('a post the owner asked for in T3 goes at once, with their words quoted; words they never wrote do not count', async () => {
  const t = afterASlackTurn();
  typed('Good. Now post that in the thread, please.');
  await agentSends(t, [{ type: 'message', to: 'thread', text: ANSWER, asked: 'post that in the thread' }]);
  expect(last(t)?.state).toBe('sent');
  expect(inChannel()).toHaveLength(1);
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'More.', asked: 'post everything to the team' }]);
  expect(last(t)?.state).toBe('awaiting_owner');
  expect(inChannel()).toHaveLength(1);
});

test('every way out waits: another channel or a person with review off, a poll change', async () => {
  const t = afterASlackTurn();
  t.preview = false;
  typed('who is on call?');
  await agentSends(t, [
    { type: 'message', to: '#random', text: 'Ali is on call' },
    { type: 'message', to: 'ali@example.test', text: 'Are you on call?' },
    { type: 'poll_change', poll: 'p1', multiple: true },
    { type: 'message', to: 'owner', text: 'Ali is on call.' },
  ]);
  expect(ledger.items(t).map((i) => i.state)).toEqual(['awaiting_owner', 'awaiting_owner', 'refused', 'sent']);
  expect(new Set(bot.messages.map((m) => m['channel']))).toEqual(new Set(['D_OWNER']));
});

test('a message from Slack is answered in its thread as before', async () => {
  const t = afterASlackTurn();
  machine.beginTurn(t, 'owner', 'thread');
  typed(null);
  await agentSends(t, [{ type: 'message', to: 'thread', text: ANSWER }]);
  expect(last(t)?.state).toBe('sent');
  expect(inChannel()).toHaveLength(1);
});

test('with T3 away nothing goes and nothing is lost: the items wait for the next pass', async () => {
  const t = afterASlackTurn();
  spyOn(t3, 'snapshot').mockImplementation(() => Promise.reject(new Error('the agent is restarting')));
  const failed = await agentSends(t, [{ type: 'message', to: 'thread', text: ANSWER }]).then(() => '', String);
  expect(failed).toContain('restarting');
  expect(existsSync(join(outbox.outboxFolder(), t.outbox, 'send.json'))).toBe(true);
  expect(ledger.items(t)).toEqual([]);
  expect(inChannel()).toEqual([]);
});

test('the owner has a message deleted from T3: it goes from the thread, and the receipt says so', async () => {
  const t = afterASlackTurn();
  machine.beginTurn(t, 'owner', 'thread');
  typed(null);
  await agentSends(t, [{ type: 'message', to: 'thread', text: ANSWER }]);
  const id = last(t)?.id;
  const ts = last(t)?.msgs?.[0]?.[1];
  machine.endTurn(t, 'answered');
  typed('Delete the message I didn’t tell you to send it in the channel???');
  const box = await agentSends(t, [{ type: 'delete', id, asked: "Delete the message I didn't tell you to send" }]);
  expect(last(t)).toMatchObject({ kind: 'edit', state: 'sent' });
  expect(bot.deleted).toEqual([String(ts)]);
  expect(JSON.stringify(receipts(box))).toContain('nobody can see it any more');
  await agentSends(t, [{ type: 'delete', id, asked: "Delete the message I didn't tell you to send" }]);
  expect(last(t)?.state).toBe('refused'); // already gone
});

test('a message whose ts was never kept is found in its thread by its words, and nothing else there is touched', async () => {
  const t = afterASlackTurn();
  typed('delete the last message');
  const now = Date.now();
  const at = (ms: number): string => (ms / 1000).toFixed(6);
  const it = ledger.add(t, 'message', 'received', { to: 'thread', label: 'this thread', text: `**${ANSWER}**` });
  ledger.move(t, it, 'sent');
  const thread = bot.thread('C_TECH', '300.1');
  thread.push({ ts: at(now), thread_ts: '300.1', user: 'BCOMPANION', text: `*${ANSWER}*` });
  thread.push({ ts: at(now + 10), thread_ts: '300.1', user: 'BCOMPANION', text: 'Picked this up' });
  thread.push({ ts: at(now + 20), thread_ts: '300.1', user: 'U_ALEX', text: ANSWER });
  await agentSends(t, [{ type: 'delete', id: it.id, asked: 'delete the last message' }]);
  expect(last(t)?.state).toBe('sent');
  expect(bot.deleted).toEqual([at(now)]);
});

test("a deletion in a colleague's turn, or one the owner did not ask for, waits for the owner", async () => {
  const t = afterASlackTurn();
  machine.beginTurn(t, 'owner', 'thread');
  typed(null);
  await agentSends(t, [{ type: 'message', to: 'thread', text: ANSWER }]);
  const id = last(t)?.id;
  machine.endTurn(t, 'answered');
  machine.beginTurn(t, 'colleague', 'thread', 'U_ALEX');
  await agentSends(t, [{ type: 'delete', id }]);
  expect(last(t)?.state).toBe('awaiting_owner');
  expect(bot.deleted).toEqual([]);
  expect(decisions.waiting().map((d) => [d.title, d.yes, d.no])).toEqual([
    ['Delete your message?', 'Delete it', 'Keep it'],
  ]);
  await click('post_send');
  expect(last(t)?.state).toBe('sent');
  expect(bot.deleted).toHaveLength(1);
});

test('a quote is the owner’s own words: whole for a short answer, a run of their words otherwise', () => {
  expect(gate.quotes('yes', 'Yes')).toBe(true);
  expect(gate.quotes('yes, and why?', 'yes')).toBe(false);
  expect(gate.quotes('انشرها في القناة الآن', 'انشرها في القناة')).toBe(true);
  expect(gate.quotes('Tell Ali it’s done', "tell ali it's done")).toBe(true);
  expect(gate.quotes('why 686?', '')).toBe(false);
  expect(gate.quotes('why 686?', undefined)).toBe(false);
});

test('an edit nobody asked for waits too, and goes at once when the owner asks', async () => {
  const t = afterASlackTurn();
  machine.beginTurn(t, 'owner', 'thread');
  typed(null);
  await agentSends(t, [{ type: 'message', to: 'thread', text: ANSWER }]);
  const id = last(t)?.id;
  machine.endTurn(t, 'answered');
  typed('is 45 right?');
  await agentSends(t, [{ type: 'edit', id, text: 'It is 44.' }]);
  expect(last(t)?.state).toBe('awaiting_owner');
  expect(JSON.stringify(inChannel())).not.toContain('44');
  typed('fix the number in your message');
  await agentSends(t, [{ type: 'edit', id, text: 'It is 44.', asked: 'fix the number in your message' }]);
  expect(last(t)?.state).toBe('sent');
});
