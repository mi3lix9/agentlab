// What is meant for the owner alone never lands where others read: every card and note for them (a preview, an approval, a
// login, a person's answer, a line saying what went out) is placed in their DM or the case's private thread, whatever
// the placement table says for the conversation; a case's own channel is no way round the private-case rules; a question
// box in a thread others read goes to the owner's private thread.
import { bot, click, fresh, IDLE_RECORD, ROUTE, slack, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as policy from '@agentlab/core/policy';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { conversations, placement, type Kind, type PlaceFacts } from '#backend/src/features/conversations/index.ts';
import { notices, outbox } from '#backend/src/features/outbox/index.ts';
import { ledger, machine, newTask, tasking, type Json, type Task } from '#backend/src/features/tasks/index.ts';
import { agentSends } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

const PRIVATE = { ch: 'D_OWNER', ts: '901.1' };
const COPY = { ch: 'D_OWNER', ts: '900.1' };

function made(channel: string, ts: string, who: string | null, over: Partial<Task> = {}): Task {
  const t = newTask(channel, ts, 'T1', 'gifts', `${channel}-${ts}`, ts, null, ROUTE, {
    party: machine.partyOf(who),
    ...over,
  });
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

// A colleague's case in its mode: the owner follows it from threads in their DM.
function colleaguesCase(mode: 'shared' | 'private', ts = '301.1'): Task {
  const t = made('C_TECH', ts, 'U_ALEX');
  machine.openCase(t, 'own', PRIVATE, COPY, mode);
  machine.beginTurn(t, 'colleague', 'thread', 'U_ALEX');
  return t;
}

// Every shape of conversation a card for the owner can come out of: where it was said and who said it.
const SHAPES: readonly [string, () => Task][] = [
  ['the owner in a channel thread', () => made('C_TECH', '300.1', null)],
  ['the owner in a channel thread that moved to its own', () => made('C_TECH', '300.2', null, { moved: true })],
  ['the owner in their own DM', () => made('D_OWNER', '300.3', null)],
  ['a colleague in a channel, no case', () => made('C_TECH', '300.4', 'U_ALEX')],
  ['a colleague in their own DM, no case', () => made('D_ALEX', '300.5', 'U_ALEX')],
  ['a colleague, a shared case', () => colleaguesCase('shared')],
  ['a colleague, a private case', () => colleaguesCase('private')],
];

test.each(SHAPES)("every notice kind for %s lands in the owner's DM or the case's private thread", async (_, make) => {
  for (const kind of policy.KINDS) {
    const t = make();
    const { channel: ch, thread } = await notices.place(kind, t);
    expect(ch).toBe('D_OWNER');
    if (t.case) expect(thread).toBe(t.case.private.ts);
    if (t.channel !== 'D_OWNER') expect([ch, thread]).not.toEqual([t.channel, t.thread_ts]);
    expect([ch, thread]).not.toEqual([t.source_ch, t.source_thread]);
    const owner = await conversations.aim(t, 'owner');
    expect([owner.channel, owner.thread]).toEqual([ch, thread]);
  }
});

test("no row of the placement table puts what is for the owner alone in a guest's own chat", () => {
  const kinds: Kind[] = [
    'case',
    'errand',
    'reply',
    'team_look',
    'digest',
    'review',
    'draft',
    'request',
    'notice',
    'task',
  ];
  for (const kind of kinds) {
    for (const bits of Array.from({ length: 16 }, (_, n) => n)) {
      const f: PlaceFacts = {
        kind,
        group: Boolean(bits & 1),
        guest: Boolean(bits & 2),
        opened: Boolean(bits & 4),
        toOwner: true,
        byOwner: Boolean(bits & 8),
      };
      expect(placement(f)).not.toBe('asker');
    }
  }
});

test("a preview card for a colleague's post in the channel they asked in goes to the owner, not to that channel", async () => {
  const t = made('C_TECH', '310.1', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: 'C_TECH', text: 'A post for everyone' }]);
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
  expect(ledger.items(t).at(-1)?.state).toBe('awaiting_owner');
  const cards = bot.messages.filter((m) => m['text'] === 'Post this?');
  expect(cards.map((m) => m['channel'])).toEqual(['D_OWNER']);
});

test("the owner's own preview card, and the line saying it went out, stay out of the channel thread", async () => {
  const t = made('C_TECH', '311.1', null);
  t.preview = true;
  await agentSends(t, [{ type: 'message', to: '#random', text: 'Lunch on Thursday' }]);
  expect(ledger.items(t).at(-1)?.state).toBe('awaiting_owner');
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
  expect(bot.messages.filter((m) => m['text'] === 'Post this?').map((m) => m['channel'])).toEqual(['D_OWNER']);
  await click('post_send');
  expect(ledger.items(t).at(-1)?.state).toBe('sent');
  expect(bot.messages.some((m) => m['channel'] === 'C_RANDOM')).toBe(true);
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]); // no "posted in #random" line there
});

test("an approval card for the owner's own task in a channel goes to their DM, not the channel thread", async () => {
  const t = made('C_TECH', '312.1', null);
  await agentSends(t, [{ type: 'approval', action: 'Drop the staging table', details: 'orders_staging' }]);
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
  expect(JSON.stringify(bot.messages.filter((m) => m['channel'] === 'D_OWNER'))).toContain('Approve?');
});

test('an approval card and a login card for a colleague without a case go to the owner, not the channel', async () => {
  const t = made('C_TECH', '312.2', 'U_ALEX');
  await agentSends(t, [{ type: 'approval', action: 'Drop the staging table', details: 'orders_staging' }]);
  await agentSends(t, [{ type: 'credential', service: 'ExampleApp', username: 'alex', password: 'x'.repeat(12) }]);
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
  expect(JSON.stringify(bot.messages.filter((m) => m['channel'] === 'D_OWNER'))).toContain('their ExampleApp login');
});

test("a person's answer from another app is shown to the owner in their DM, not in the channel thread", async () => {
  t3Quiet();
  const t = made('C_TECH', '313.1', null);
  await tasking.answered(t, {
    channel: 'D_OWNER',
    ts: '5.5',
    thread: null,
    user: 'U_ALEX',
    text: 'my private reply',
    raw_text: 'my private reply',
    files: [],
    mentioned: false,
    dm: true,
    bot: false,
    native: null,
  });
  expect(JSON.stringify(bot.messages.filter((m) => m['channel'] === 'C_TECH'))).not.toContain('my private reply');
  expect(JSON.stringify(bot.messages.filter((m) => m['channel'] === 'D_OWNER'))).toContain('my private reply');
});

// --- "to" a case's own channel ----------------------------------------------------------------------------------------

test.each(['#ask-tech', 'C_TECH'])(
  '"to": "%s" in a colleague\'s private case is refused, like "thread"',
  async (to) => {
    const t = colleaguesCase('private');
    t.preview = false;
    await agentSends(t, [{ type: 'message', to, text: 'for everyone' }]);
    const it = ledger.items(t).findLast((i) => i.kind === 'message');
    expect(it?.state).toBe('refused');
    expect(it?.note).toContain('write their name');
    expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
  },
);

test('"to": "#ask-tech" in a shared case is refused and points to "thread" with "public": true', async () => {
  const t = colleaguesCase('shared');
  t.preview = false;
  await agentSends(t, [{ type: 'message', to: '#ask-tech', text: 'for everyone' }]);
  const it = ledger.items(t).findLast((i) => i.kind === 'message');
  expect(it?.state).toBe('refused');
  expect(it?.note).toContain('"public": true');
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
});

test("a colleague's post to the channel it came from waits for the owner's preview", async () => {
  const t = made('C_TECH', '314.1', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: '#ask-tech', text: 'Release today!' }]);
  expect(ledger.items(t).at(-1)?.state).toBe('awaiting_owner');
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH')).toEqual([]);
});

test("the owner's own post to the channel it came from still goes at once", async () => {
  const t = made('C_TECH', '315.1', null);
  await agentSends(t, [{ type: 'message', to: '#ask-tech', text: 'Release today!' }]);
  expect(ledger.items(t).at(-1)?.state).toBe('sent');
  expect(JSON.stringify(bot.messages.filter((m) => m['channel'] === 'C_TECH'))).toContain('Release today!');
});

// --- a question box in a thread others read -----------------------------------------------------------------------------

function sourceTurn(): Task {
  const t = colleaguesCase('private', '320.1');
  Object.assign(t, { source_ch: 'C_TECH', source_thread: '320.1' });
  machine.retakeTurn(t, 'owner', 'source', '');
  return t;
}

test("a question from a turn started in the thread a case came from goes to the owner's private thread, not that thread", async () => {
  const t = sourceTurn();
  const before = bot.messages.length;
  await tasking.reply(t, 'Which table should I drop?', 'Tag me in this thread to answer.', 'asked you');
  const after = bot.messages.slice(before);
  expect(JSON.stringify(after.filter((m) => m['channel'] === 'C_TECH'))).not.toContain('Which table');
  expect(JSON.stringify(after.filter((m) => m['channel'] === 'D_OWNER'))).toContain('Which table should I drop?');
});

test("the note about a question box in T3 goes to the owner's private thread when the turn is in a public thread", async () => {
  t3Quiet();
  spyOn(t3, 'record').mockResolvedValue({ ...IDLE_RECORD, question: true });
  spyOn(t3, 'answer').mockResolvedValue({ ok: false, error: 'runtime_mode_escalation_denied' });
  const t = sourceTurn();
  await tasking.followUp(t, 'the second one', null, '9.5', 'source');
  const note = (m: Json): boolean => String(m['text']).includes('question box in T3');
  expect(bot.messages.filter((m) => m['channel'] === 'C_TECH').some(note)).toBe(false);
  expect(bot.messages.filter((m) => m['channel'] === 'D_OWNER').some(note)).toBe(true);
});

// --- "to": "owner" in a guest's private chat -------------------------------------------------------------------------

test('"owner" is refused where the conversation is a private chat between two other people', () => {
  const t = made('C_TECH', '330.1', 'U_ALEX');
  spyOn(chat, 'guestPrivate').mockReturnValue(true);
  const [target, , problem] = outbox.resolve(t, 'owner');
  expect(target).toBe('');
  expect(problem).toContain('send an "approval"');
  const mine = made('C_TECH', '330.2', null);
  expect(outbox.resolve(mine, 'owner')[0]).toBe('owner'); // the owner's own ask is theirs to read
});
