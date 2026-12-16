import { bot, click, fresh, got, ROUTE, slack } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MESSAGE_MAX } from '@agentlab/platform/chat/text';
import { longText } from '#tests/backend/support/companion/long-text.ts';
import { noConfig } from '@agentlab/platform/companion';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { COMP, config } from '#tests/backend/support/companion/env.ts';
import { gate, notices, outbox } from '#backend/src/features/outbox/index.ts';
import * as posts from '#backend/src/features/posts/utils/posts.ts';
import {
  attachments,
  ledger,
  machine,
  newTask,
  tasking as tasks,
  type Item,
  type Json,
  type Task,
} from '#backend/src/features/tasks/index.ts';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { agentSends, receipts } from '#tests/backend/support/companion/helpers-tasks.ts';

beforeEach(async () => {
  await fresh();
  useSlack(slack);
});
afterEach(() => {
  mock.restore();
});

interface Receipt {
  id: string;
  state: string;
  note: string;
  to: unknown;
  files: Json[];
}

function rows(box: string): Receipt[] {
  return receipts(box) as Receipt[];
}

function taskIn(channel = 'C_TECH', thread = '300.1', guest: string | null = null): Task {
  const t = newTask(channel, thread, 'T1', 'logo', `${channel}-${thread}`, thread, null, ROUTE, {
    party: machine.partyOf(guest),
  });
  if (guest) machine.openCase(t, 'own', { ch: 'D_OWNER', ts: '900.1' }, { ch: 'D_OWNER', ts: '899.1' });
  machine.beginTurn(t, guest ? 'colleague' : 'owner', 'thread');
  chat.heard(channel, thread, thread, guest); // the message that started it, as the listener heard it
  mkdirSync(join(outbox.outboxFolder(), t.outbox), { recursive: true });
  return t;
}

function states(it: Item | undefined): [string, string, string][] {
  return (it?.attachments ?? []).map((a) => [a.name, a.state, a.note]);
}

function put(t: Task, ...names: string[]): void {
  for (const n of names) writeFileSync(join(outbox.outboxFolder(), t.outbox, n), 'x');
}

function last(t: Task): Item | undefined {
  return ledger.items(t).at(-1);
}

test('a message of the longest size reaches Slack whole: split across messages, nothing dropped', async () => {
  const t = taskIn();
  const text = longText(MESSAGE_MAX);
  expect(text).toHaveLength(MESSAGE_MAX);
  await agentSends(t, [{ type: 'message', to: 'thread', text: text + 'X'.repeat(500) }]); // more than the cap is cut
  expect(last(t)?.text).toBe(text.trimEnd());
  expect(last(t)?.text).not.toContain('XXXX');
  const shown = bot.messages.filter((m) => m['channel'] === 'C_TECH').map((m) => JSON.stringify(m));
  expect(shown.length).toBeGreaterThan(1);
  const all = shown.join('');
  const lastLine = text.split('\n').at(-1) ?? '';
  expect(all).toContain('line 0 ');
  expect(all).toContain(lastLine.slice(0, 20));
  expect(all).toContain(lastLine.slice(-10));
  expect(last(t)?.state).toBe('sent');
});

test('a long message waiting for the owner keeps working buttons: Send it delivers it whole', async () => {
  const t = taskIn();
  const text = longText(11_500);
  await agentSends(t, [{ type: 'message', to: 'Ali', text }]);
  const item = got(last(t), 'item');
  expect(item.state).toBe('awaiting_owner');
  const cards = bot.messages.filter((m) => JSON.stringify(m['blocks'] ?? '').includes('post_send'));
  expect(cards).toHaveLength(1); // one message carries the buttons: the one the item's card is
  expect(bot.messages.filter((m) => m['channel'] === 'D_U_ALI')).toEqual([]);
  await click('post_send');
  expect(last(t)?.state).toBe('sent');
  const cardTs = `${bot.messages.indexOf(got(cards[0], 'card')) + 1}.0`;
  const rewritten = bot.updates.filter((u) => u['ts'] === cardTs);
  expect(rewritten.length).toBeGreaterThan(0); // the message with the buttons is the one rewritten
  expect(JSON.stringify(rewritten)).not.toContain('post_send'); // and it has no buttons now
  const toAli = bot.messages.filter((m) => m['channel'] === 'D_U_ALI').map((m) => JSON.stringify(m));
  expect(toAli.length).toBeGreaterThan(1); // split, in order
  expect(toAli.join('')).toContain((text.split('\n').at(-1) ?? '').slice(-10));
});

test('a long text with files goes as messages first and then the files, never cut for a caption', async () => {
  const t = taskIn();
  put(t, 'proof.png');
  const text = longText(5000);
  await agentSends(t, [{ type: 'message', to: 'thread', text, files: ['proof.png'] }]);
  const inThread = bot.messages.filter((m) => m['channel'] === 'C_TECH' && m['thread_ts'] === '300.1');
  expect(inThread.map((m) => JSON.stringify(m)).join('')).toContain((text.split('\n').at(-1) ?? '').slice(-10));
  const up = got(bot.uploads[0], 'upload');
  expect(up['initial_comment']).toBeUndefined();
  expect(JSON.stringify(bot.messages)).not.toContain('the rest is in the T3 chat');
  expect(last(t)?.state).toBe('sent');
});

test('a short text with files stays the files caption', async () => {
  const t = taskIn();
  put(t, 'proof.png');
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'Proof', files: ['proof.png'] }]);
  expect(got(bot.uploads[0], 'upload')['initial_comment']).toBe('Proof');
});

// Slack refuses the nth message posted from now on; -> a counter of the posts tried.
function secondPostFails(): { tried: () => number } {
  let posts = 0;
  const post = bot.chat.postMessage.bind(bot.chat);
  spyOn(bot.chat, 'postMessage').mockImplementation((kw) => {
    posts += 1;
    return posts === 2 ? Promise.reject(new Error('ratelimited')) : post(kw);
  });
  return { tried: () => posts };
}

const piecesWith = (channel: string, mark: string): number =>
  bot.messages.filter((m) => m['channel'] === channel && JSON.stringify(m).includes(mark)).length;

test('a long message that stops partway keeps its first part, says so, and is never sent again', async () => {
  const t = taskIn();
  const failing = secondPostFails();
  await agentSends(t, [{ type: 'message', to: 'thread', text: longText(MESSAGE_MAX) }]);
  expect(failing.tried()).toBeGreaterThanOrEqual(2);
  expect(last(t)?.state).toBe('sent'); // what is out stays out, and the agent is not asked to send it all again
  expect(last(t)?.note).toContain('only 1 of 2 messages were sent');
  expect(last(t)?.note).toContain('ratelimited');
  expect(piecesWith('C_TECH', 'line 0 ')).toBe(1); // the first part, once
  expect(bot.text()).toContain('only 1 of 2 messages were sent'); // the owner is told how far it got
  expect(ledger.handedOver(t)).toBe(true);
});

test('a long preview that stops partway when the owner says send is not sent twice by pressing again', async () => {
  const t = taskIn();
  await agentSends(t, [{ type: 'message', to: 'Ali', text: longText(MESSAGE_MAX) }]);
  secondPostFails(); // the card's own pieces are out; the next posts are the delivery to Ali
  const before = bot.messages.length;
  await click('post_send');
  expect(piecesWith('D_U_ALI', 'line 0 ')).toBe(1);
  expect(last(t)?.state).toBe('sent');
  expect(last(t)?.note).toContain('only');
  await click('post_send'); // a second press on the same card
  expect(piecesWith('D_U_ALI', 'line 0 ')).toBe(1); // still once: nothing is sent again
  expect(bot.messages.length).toBeGreaterThan(before);
});

test('a thread opened with a long text that stops partway still returns its head', async () => {
  const failing = secondPostFails();
  const [ts] = await got(slack, 'slack').startThread('C_TECH', 'x', 'Head', { md: longText(11_500) });
  expect(failing.tried()).toBeGreaterThanOrEqual(2);
  expect(ts).toBeTruthy(); // so no caller opens a second thread
  expect(piecesWith('C_TECH', 'line 0 ')).toBe(1);
  expect(got(slack, 'slack').lastError()).toContain('only 1 of 2 messages were sent');
});

test('only the first piece of a long text is also sent to the channel', async () => {
  await got(slack, 'slack').post('C_TECH', '300.1', 'x', { md: longText(11_500), broadcast: true });
  const pieces = bot.messages.filter((m) => m['channel'] === 'C_TECH');
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces[0]?.['reply_broadcast']).toBe(true);
  for (const m of pieces.slice(1)) expect(m['reply_broadcast']).toBeUndefined();
});

test('a long text is edited in place only as a card’s first piece, never half done', async () => {
  const s = got(slack, 'slack');
  const ts = (await s.post('C_TECH', '300.1', 'x', { md: longText(11_500) })) ?? '';
  expect(await s.update('C_TECH', ts, 'x', { md: longText(11_500) })).toBe(false);
  expect(s.lastError()).toContain('too long to edit in place');
  expect(bot.updates).toEqual([]);
  expect(await s.update('C_TECH', ts, 'x', { md: longText(11_500), firstPiece: true })).toBe(true);
  expect(bot.updates).toHaveLength(1);
  expect(await s.update('C_TECH', ts, 'x', { md: 'short again' })).toBe(true); // a short text edits as ever
  const failure = await Promise.resolve()
    .then(() => s.updateCaption('C_TECH', ts, longText(5000)))
    .then(() => '', String);
  expect(failure).toContain('too long for a caption');
});

test('an edit of a long message the task sent fails loudly instead of editing only its first message', async () => {
  const t = taskIn('D_OWNER', '302.1');
  await agentSends(t, [{ type: 'message', to: '#ask-tech', text: longText(11_000) }]);
  await click('post_send');
  const sent = got(ledger.items(t)[0], 'item');
  expect(sent.state).toBe('sent');
  await agentSends(t, [{ type: 'edit', id: sent.id, text: 'a short correction' }]);
  await click('post_send');
  expect(bot.updates.filter((u) => u['channel'] === 'C_TECH')).toEqual([]); // nothing was changed
  expect(last(t)?.state).toBe('failed');
  expect(last(t)?.note).toContain("can't be edited in place");
});

test('a long text with files whose upload fails still counts as sent: only the files were lost', async () => {
  const t = taskIn();
  put(t, 'proof.png');
  spyOn(bot, 'filesUploadV2').mockRejectedValue(new Error('upload broke'));
  await agentSends(t, [{ type: 'message', to: 'thread', text: longText(5000), files: ['proof.png'] }]);
  expect(piecesWith('C_TECH', 'line 0 ')).toBe(1);
  expect(states(last(t))[0]?.[1]).toBe('failed');
  expect(last(t)?.apart).toBe(true);
  expect(ledger.handedOver(t)).toBe(true); // the text reached them
});

test('the pieces of a long text that opens a thread all go into it', async () => {
  const opened = await got(slack, 'slack').startThread('C_TECH', 'x', 'Head', { md: longText(11_500) });
  const [ts] = opened;
  expect(ts).toBeTruthy();
  const pieces = bot.messages.filter((m) => m['channel'] === 'C_TECH');
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces[0]?.['thread_ts']).toBeUndefined();
  for (const m of pieces.slice(1)) expect(m['thread_ts']).toBe(ts);
});

test("files go into the task's own thread", async () => {
  const t = taskIn();
  writeFileSync(join(outbox.outboxFolder(), t.outbox, 'proof.png'), 'png');
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'Proof', files: ['proof.png', 'notes.txt'] }]);
  expect(bot.uploads.map((u) => [u['channel_id'], u['thread_ts']])).toEqual([['C_TECH', '300.1']]);
  expect(bot.messages.some((m) => m['channel'] === 'D_OWNER')).toBe(false);
  const items = ledger.items(t);
  expect(items).toHaveLength(1);
  expect(items[0]?.state).toBe('sent');
  expect(states(items[0])).toEqual([
    ['proof.png', 'sent', ''],
    ['notes.txt', 'held', 'missing'],
  ]);
});

test('files for someone by DM go with the message once the owner sends it', async () => {
  const t = taskIn();
  const files = ['TDF-trees.xlsx', 'claims.zip', 'run.sh'];
  put(t, ...files);
  const box = await agentSends(t, [{ type: 'message', to: 'Ali', text: 'The tree sheet.', files }]);
  const card = bot.text();
  expect(card).toContain('_With 2 files: TDF-trees.xlsx, claims.zip_');
  expect(card).toContain('Held back: run.sh (file type not allowed)');
  expect(bot.uploads).toEqual([]); // nothing leaves before the owner says so
  await click('post_send');
  expect(bot.uploads).toHaveLength(1);
  const up = got(bot.uploads[0], 'upload');
  expect(up['channel_id']).toBe('D_U_ALI');
  expect((up['file_uploads'] as Json[]).map((f) => f['filename'])).toEqual(['TDF-trees.xlsx', 'claims.zip']);
  expect(last(t)?.note).toBe(
    'Message sent to Ali by DM · files: TDF-trees.xlsx sent · claims.zip sent · run.sh held (file type not allowed)',
  );
  const r = rows(box);
  expect(r).toHaveLength(1);
  expect(r[0]?.state).toBe('sent');
  expect(r[0]?.files).toEqual([
    { name: 'TDF-trees.xlsx', state: 'sent', why: '' },
    { name: 'claims.zip', state: 'sent', why: '' },
    { name: 'run.sh', state: 'held', why: 'file type not allowed' },
  ]);
});

test('files alone need no text and a poll cannot carry them', async () => {
  const t = taskIn();
  put(t, 'chart.png');
  await agentSends(t, [{ type: 'message', to: '#ask-tech', files: ['chart.png'] }]);
  expect(bot.uploads.map((u) => u['channel_id'])).toEqual(['C_TECH']);
  expect(last(t)?.state).toBe('sent');
  const poll = { question: 'Ship?', options: ['Yes', 'No'], closes: '2099-01-01T00:00:00+00:00' };
  await agentSends(t, [{ type: 'message', to: '#ask-tech', text: 'Vote', poll, files: ['chart.png'] }]);
  expect(last(t)?.note).toContain("a poll can't carry files");
  expect(states(last(t))).toEqual([['chart.png', 'withheld', 'refused']]);
});

test('files of a message the owner turns down are withheld', async () => {
  const t = taskIn();
  put(t, 'a.pdf');
  await agentSends(t, [{ type: 'message', to: 'Ali', text: 'Here', files: ['a.pdf'] }]);
  await click('post_skip');
  expect(states(last(t))).toEqual([['a.pdf', 'withheld', 'rejected by the owner']]);
  expect(bot.uploads).toEqual([]);
});

test('a failed upload marks its files failed and the message still sent', async () => {
  const t = taskIn('C_TECH', '300.1', 'U_ALEX');
  put(t, 'a.pdf');
  spyOn(bot, 'filesUploadV2').mockRejectedValue(new Error('file_upload_failed'));
  await agentSends(t, [{ type: 'message', to: 'colleague', text: 'Here', files: ['a.pdf'] }]);
  expect(last(t)?.state).toBe('sent');
  expect(states(last(t))[0]?.[1]).toBe('failed');
  expect(states(last(t))[0]?.[2]).toContain("Slack didn't take it:");
  expect(states(last(t))[0]?.[2]).toContain('file_upload_failed');
  expect(bot.text()).toContain("went without a.pdf (failed: Slack didn't take it"); // the owner's case says so
});

test('a message cannot be recorded sent while its files wait', () => {
  const t = taskIn();
  put(t, 'a.pdf');
  const it = ledger.add(t, 'message', null, { to: 'people', label: 'Ali', text: 'x', files: ['a.pdf'] });
  attachments.check(it, join(outbox.outboxFolder(), t.outbox));
  expect(() => ledger.move(t, it, 'sent')).toThrow('still waiting to go');
});

test('the agent is told how to send files to anyone', () => {
  const rules = briefs.sending('/box', 'Sam', []);
  expect(rules).toContain('any message can carry them, whoever it is to');
  expect(rules).toContain('xlsx');
  expect(rules).toContain('50 MB');
});

test('a message to its own channel is a new message there at once', async () => {
  const t = taskIn();
  await agentSends(t, [{ type: 'message', to: '#ask-tech', text: 'Release today!' }]);
  const sent = bot.messages.find((m) => str(m['text']).startsWith('Release'));
  expect(sent?.['channel']).toBe('C_TECH');
  expect(sent?.['thread_ts'] ?? null).toBeNull();
  expect(JSON.stringify(bot.actions())).not.toContain('post_send');
});

test("a colleague's approval goes to the case and nothing to them", async () => {
  const t = taskIn('C_TECH', '300.1', 'U_ALEX');
  await agentSends(t, [{ type: 'approval', action: 'Change the live logo setting', details: 'x' }]);
  const ask = bot.messages.find((m) => String(m['text']).startsWith('Approve?'));
  expect([ask?.['channel'], ask?.['thread_ts']]).toEqual(['D_OWNER', '900.1']);
  expect(bot.actions()).toContainEqual(['errand_approve', 'errand_reject']);
  expect(bot.messages.some((m) => m['channel'] === 'C_TECH')).toBe(false); // the agent tells them, if it chooses
  expect(t.phase).toBe('waiting_owner');
});

test("a colleague's post elsewhere is previewed in the case", async () => {
  const t = taskIn('C_TECH', '300.1', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: '#random', text: 'Logo is bigger now' }]);
  const preview = bot.messages.find((m) => m['text'] === 'Post this?');
  expect([preview?.['channel'], preview?.['thread_ts']]).toEqual(['D_OWNER', '900.1']);
  expect(bot.messages.some((m) => str(m['text']).startsWith('Logo'))).toBe(false);
});

test("in a colleague's case thread means nothing: name them", async () => {
  const t = taskIn('C_TECH', '300.1', 'U_ALEX');
  await agentSends(t, [{ type: 'message', to: 'thread', text: 'x' }]);
  const items = ledger.items(t);
  expect(items).toHaveLength(1);
  expect(items[0]?.state).toBe('refused');
  expect(items[0]?.note).toContain('write their name as "to"');
});

const CERTS = ['claims-print.pdf', 'claims.zip', 'claims-links.csv'];
const WRAPPED = { messages: [{ to: 'thread', text: 'Claim certificates, ready to print.', files: CERTS }] }; // live #4
const LIVE_THIS_THREAD = { type: 'message', to: 'this thread', text: 'Claim certificates.', files: CERTS }; // live #5

function inThread(t: Task): Json[] {
  return bot.messages.filter((m) => m['channel'] === t.channel && m['thread_ts'] === t.thread_ts);
}

test('the refused live items now go or say exactly how to fix them', async () => {
  const t = taskIn();
  put(t, ...CERTS);
  const box = await agentSends(t, [], WRAPPED);
  const r = rows(box);
  expect(r).toHaveLength(1);
  expect(r[0]?.state).toBe('refused');
  expect(r[0]?.note).toContain('not wrapped in an object');
  expect(r[0]?.note).toContain('"type": "message"');
  expect(bot.uploads).toEqual([]);
  expect(inThread(t)).toEqual([]); // nothing in the thread others read
  await agentSends(t, [LIVE_THIS_THREAD]);
  expect(bot.uploads).toHaveLength(1);
  expect([bot.uploads[0]?.['channel_id'], bot.uploads[0]?.['thread_ts']]).toEqual(['C_TECH', '300.1']);
  expect(last(t)?.state).toBe('sent');
  expect(rows(box).at(-1)?.to).toBe('thread'); // never the label "this thread", which the agent copied back
});

for (const to of ['thread', 'here', '@here', 'this thread', 'This Thread', 'the thread', '', null]) {
  test(`words for this thread mean the task's own thread, never a person: ${String(to)}`, async () => {
    if (slack) {
      spyOn(slack, 'findUser').mockImplementation((n: string) => {
        throw new Error(`looked up a person called ${n}`);
      });
    }
    const t = taskIn();
    await agentSends(t, [{ type: 'message', text: 'Hi', ...(to === null ? {} : { to }) }]);
    const items = ledger.items(t);
    expect(items.map((i) => [i.to, i.state])).toEqual([['thread', 'sent']]);
    expect(inThread(t)).toHaveLength(1);
  });
}

for (const to of ['this thread', '', null]) {
  test(`in a colleague's case no word or silence guesses where to send: ${String(to)}`, async () => {
    const t = taskIn('C_TECH', '300.1', 'U_ALEX');
    await agentSends(t, [{ type: 'message', text: 'x', ...(to === null ? {} : { to }) }]);
    const items = ledger.items(t);
    expect(items.map((i) => [i.state, i.to])).toEqual([['refused', '']]);
    expect(inThread(t)).toEqual([]);
  });
}

for (const said of ['reply', 'post', 'send', 'dm', 'Message', 'MESSAGE']) {
  test(`a synonym of message is a message: ${said}`, async () => {
    const t = taskIn();
    await agentSends(t, [{ type: said, to: 'thread', text: 'Hi' }]);
    expect(last(t)?.state).toBe('sent');
  });
}

for (const [item, why] of [
  [{ to: 'thread', text: 'x' }, '"type" is missing'],
  [{ type: 'shout' }, '"type" "shout" is unknown'],
] as const) {
  test(`a bad type is refused with the valid ones and an example: ${why}`, async () => {
    const t = taskIn();
    const r = rows(await agentSends(t, [item]));
    expect(r).toHaveLength(1);
    expect(r[0]?.note).toContain(why);
    expect(r[0]?.note).toContain(gate.ITEM_TYPES.join(', '));
    expect(r[0]?.note).toContain(gate.EXAMPLE);
  });
}

test('a person nobody is called is refused with what to may be', async () => {
  const t = taskIn();
  const r = rows(await agentSends(t, [{ type: 'message', to: 'Nobody Here', text: 'x' }]));
  expect(r).toHaveLength(1);
  expect(r[0]?.note).toContain('Nobody in Slack is called');
  expect(r[0]?.note).toContain('"thread"');
});

test('refusals reach the owner alone and once per task', async () => {
  const t = taskIn();
  await agentSends(t, [{ type: 'shout' }]);
  await agentSends(t, [], WRAPPED);
  await agentSends(t, [{ type: 'message', to: 'Nobody Here', text: 'x' }]);
  expect(ledger.items(t).map((i) => i.state)).toEqual(['refused', 'refused', 'refused']);
  expect(inThread(t)).toEqual([]); // colleagues read that thread
  const told = bot.messages.filter((m) => m['channel'] === 'D_OWNER');
  // the owner reads it in the conversation's own thread in their DM: its head, then the one refusal in it
  const refusals = told.filter((m) => JSON.stringify(m).includes('it was told how'));
  expect(refusals).toHaveLength(1);
  expect(told).toHaveLength(2);
  expect(told[0]?.['thread_ts']).toBeUndefined();
  expect(refusals[0]?.['thread_ts']).toBeDefined();
  expect(JSON.stringify(refusals[0])).not.toContain(':warning:');
});

function taskPrompt(
  openPolls: briefs.OpenPoll[],
  guest: string | null = null,
  extra: Partial<briefs.TaskBrief> = {},
): string {
  return briefs.task({
    ask: 'x',
    owner: 'Sam',
    conversation: briefs.conversationOf('C1', '5.1', { thread: true, msgs: [] }),
    lines: [],
    files: [],
    folder: 'f',
    channels: [],
    openPolls,
    guest,
    ...extra,
  });
}

const LUNCH: briefs.OpenPoll = {
  id: 'p1',
  question: 'Lunch?',
  channel: 'C1',
  multiple: false,
  closes: Date.now() + 60_000,
  here: false,
};

test('the prompts name only types and thread words the outbox takes', () => {
  const texts = [
    taskPrompt([LUNCH]),
    taskPrompt([], 'Alex'),
    briefs.errand('Alex', 'Slack', 'Sam', 'send the invoice', [], [], 'f'),
    briefs.hubAsk('x', 'Sam', 'C1', [], 'f', true, [LUNCH]),
  ];
  texts[0] += briefs.standardStart('f'); // a chat started on the standard model
  const named = new Set(texts.flatMap((p) => [...p.matchAll(/"type": "(\w+)"/g)].map((m) => m[1] ?? '')));
  expect([...named].sort()).toEqual([...gate.ITEM_TYPES].sort()); // every type described is taken, and the reverse
  for (const p of texts) expect(p).toContain('never wrapped in another object');
  expect(gate.itemType(JSON.parse(gate.EXAMPLE) as Json)).toEqual(['message', '']); // the fix-it example passes itself
  const t = taskIn();
  for (const [, word] of (texts[0] ?? '').matchAll(/"(\w+)": this thread/g)) {
    expect(outbox.resolve(t, word)[0]).toBe('thread');
  }
  expect(outbox.resolve(t, 'owner')[0]).toBe('owner');
});

test("a colleague's task says who hears what and what needs approval", () => {
  const p = taskPrompt([], 'Alex', { ask: 'make it bigger' });
  expect(p).toContain('Alex asked in');
  expect(p).toContain("Needs Sam's OK first");
  expect(p).toContain('"type": "approval"');
  expect(p).toContain('Alex** hears only the messages you send them ("to": "Alex")');
  expect(p).toContain('Sam** hears only what you send them ("to": "owner")');
  expect(p).toContain('Nothing you write at the end of a turn is posted');
  expect(p).toContain('receipts.json');
  expect(p).not.toContain('work accounts'); // neither is theirs to use
  expect(p).not.toContain('poll');
  expect(taskPrompt([])).not.toContain('Alex');
  expect(p).not.toContain('approved this request');
});

test("the owner's instructions come labelled by layer and empty ones are left out", () => {
  const p = briefs.instructions('Be brief.', 'Telegram', 'Answer in German.', 'Reviews', 'Name the risk first.');
  expect(p).toContain('Your instructions (everywhere):\nBe brief.');
  expect(p).toContain('On Telegram (this conversation):\nAnswer in German.');
  expect(p).toContain('For this kind of work (your rule "Reviews"):\nName the risk first.');
  const only = briefs.instructions('', 'Slack', 'Use threads.');
  expect(only).toContain('On Slack (this conversation)');
  expect(only).not.toContain('everywhere');
  expect(only).not.toContain('kind of work');
  expect(briefs.instructions('', 'Slack', '  ')).toBe(''); // nothing set: the prompt is as it was
});

test('new work carries the instructions for its app and its rule', () => {
  spyOn(COMP, 'config').mockReturnValue({ ...noConfig(), instructions: { companion: 'Be brief.' } });
  const rule = {
    id: 'a',
    position: 0,
    enabled: true,
    note: '',
    match: { work: ['errand'] },
    action: { do: 'instructions', text: 'Cc me.' },
  };
  spyOn(config, 'rules').mockReturnValue([rule]);
  const task = tasks.instructionsFor('C1', notices.about('C1', 'task'));
  expect(task).toContain('Be brief.');
  expect(task).not.toContain('Cc me.');
  expect(tasks.instructionsFor('C1', notices.about('C1', 'errand', 'U_ALEX'))).toContain('Cc me.');
});

test('an approved ask checks back when a follow-up leaves it or wants sensitive data', () => {
  const p = taskPrompt([], 'Alex', { ask: 'make it bigger', approved: true });
  expect(p).toContain('Sam approved this request as Alex asked it above, and only that');
  expect(p).toContain('clearly bigger job');
  expect(p).toContain('sensitive or confidential information');
  expect(p).toContain('"approval"');
});

test('a new message gets only recent context and is not called a thread', async () => {
  const seen: Json = {};
  spyOn(bot.conversations, 'history').mockImplementation((kw: Json) => {
    Object.assign(seen, kw);
    return Promise.resolve({ ok: true, messages: [{ ts: '1000.0', text: 'hello' }] });
  });
  const msgs = (await slack?.threadMessages('C1', '1000.0', '1000.0')) ?? [];
  expect(msgs).toHaveLength(1);
  const m = got(msgs[0], 'message');
  expect([m.ts, m.text, m.native]).toEqual(['1000.0', 'hello', { ts: '1000.0', text: 'hello' }]);
  expect(Number(seen['oldest'])).toBe(1000 - 15 * 60);
  const p = taskPrompt([], 'Alex', {
    ask: 'hello',
    lines: ['hello'],
    conversation: briefs.conversationOf('C1', '5.1', { thread: false, msgs: [] }),
  });
  expect(p).toContain('new message');
  expect(p).not.toContain('whole thread');
  expect(taskPrompt([])).toContain('whole thread');
});

test('a sent message can be edited after a preview', async () => {
  const t = taskIn('D_OWNER', '301.1');
  await agentSends(t, [{ type: 'message', to: '#ask-tech', text: "Post-mortem for last night's outage" }]);
  await click('post_send');
  const items = ledger.items(t);
  expect(items).toHaveLength(1);
  const sent = got(items[0], 'item');
  expect(sent.state).toBe('sent');
  expect(sent.where).toBe('in #ask-tech');
  const posted = (sent.msgs as unknown[])[0];
  expect(briefs.editing('Sam', posts.sentList(t))).toContain(`- ${sent.id}: in #ask-tech:`);
  await agentSends(t, [{ type: 'edit', id: sent.id, text: "Post-mortem for today's outage" }]);
  expect(bot.messages.at(-1)?.['text']).toBe('Edit this?');
  expect(JSON.stringify(bot.messages.at(-1))).toContain('Edit it');
  await click('post_send');
  const edited = bot.updates.find((u) => u['channel'] === 'C_TECH');
  expect([edited?.['channel'], edited?.['ts']]).toEqual(posted as [string, string]);
  expect(JSON.stringify(edited)).toContain("today's outage");
  expect(sent.text).toBe("Post-mortem for today's outage");
  expect(last(t)?.state).toBe('sent');
});

test('an edit of a message it never sent is refused', async () => {
  const t = taskIn();
  await agentSends(t, [{ type: 'edit', id: '3', text: 'x' }]);
  const items = ledger.items(t);
  expect(items).toHaveLength(1);
  expect(items[0]?.state).toBe('refused');
  expect(items[0]?.note).toContain('names no message this task sent');
  expect(bot.text()).toContain('names no message this task sent');
  expect(bot.updates).toEqual([]);
});
