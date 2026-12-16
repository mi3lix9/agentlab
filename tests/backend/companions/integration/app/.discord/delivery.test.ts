// Messages to a channel or people (previewed with buttons in the owner's chat, then out), button polls, hub asks and
// product-update drafts, on Discord.
import {
  SERVER,
  UPDATES,
  agent,
  agentSends,
  api,
  body,
  buttons,
  dc,
  dmOf,
  everything,
  fresh,
  got,
  ownerDm,
  press,
  say,
  sent,
} from './harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MESSAGE_MAX } from '@agentlab/platform/chat/text';
import { longText } from '#tests/backend/support/companion/long-text.ts';
import { asks } from '#backend/src/features/companions/index.ts';
import * as drafts from '#backend/src/features/posts/utils/drafts.ts';
import * as polls from '#backend/src/features/posts/utils/polls.ts';
import { keyOf, ledger, state, type Item, type Json, type Poll, type Task } from '#backend/src/features/tasks/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { BOT_ID, FRIEND, GENERAL, OTHER, STRANGER, apiError, user } from '@agentlab/platform/chat/discord/fake';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const BOT = `<@${BOT_ID}>`;
const ALI = user('1100000000000000004', 'Ali');
const raw = (id: string): string => id.replace(/^discord:/, '');

function onlyTask(): [string, Task] {
  const all = Object.entries(state.tasks);
  expect(all).toHaveLength(1);
  return got(all[0], 'task');
}

// The owner's task, started in the server channel: its thread is the message that started it.
async function aTask(): Promise<Task> {
  agent();
  await say(`${BOT} please post the release note to the team`, { channel: SERVER });
  const [, t] = onlyTask();
  api.calls.length = 0;
  return t;
}

test('a message of the longest size the agent can send reaches Discord whole, in as many messages as it takes', async () => {
  const task = await aTask();
  const text = longText(MESSAGE_MAX);
  await agentSends(task, [{ type: 'message', to: 'thread', text }]);
  const shown = everything();
  expect(shown).toContain('line 0 ');
  expect(shown).toContain(text.split('\n').at(-1) ?? '?');
});

async function sendItem(task: Task, item: Json): Promise<void> {
  await agentSends(task, [{ type: 'message', ...item }]);
}

function itemOf(task: Task): Item {
  const it = ledger.items(task).at(-1);
  if (!it) throw new Error('no item');
  return it;
}

function cardTs(task: Task): string {
  return String(itemOf(task).card?.ts);
}

// Where the owner's card is: their own thread in their DM, never the server thread others read.
function cardAt(task: Task): string {
  return String(itemOf(task).card?.ch);
}

// --- messages to a channel or people --------------------------------------------------------------------------------

test('a post is previewed with buttons, then sent to the channel when posted', async () => {
  const task = await aTask();
  await sendItem(task, { to: '#random', text: 'Release 4.2 is out. **Thanks** all!' });
  const where = cardAt(task).replace(/^discord:/, '');
  expect(where).not.toBe(task.thread_ts); // not in the server thread others read: the owner's own thread in their DM
  expect(
    sent(task.thread_ts)
      .map(([, b]) => body(b))
      .join('\n'),
  ).not.toContain('Release 4.2');
  const preview = sent(where).find(([, b]) => body(b).includes('Release 4.2'))?.[1] ?? {};
  expect(body(preview)).toContain(`To <#${OTHER}>`);
  expect(body(preview)).toContain('Release 4.2 is out');
  const ids = buttons(where, cardTs(task));
  expect(ids).toHaveLength(2);
  expect(ids[0]).toContain('|');
  for (const id of ids) expect(id.length).toBeLessThanOrEqual(100);
  expect(labels(api.in(where).find((m) => m['id'] === cardTs(task)) ?? {})).toEqual(['Post it', "Don't post"]);
  expect(sent(OTHER)).toEqual([]); // nothing posted yet
  expect(itemOf(task).state).toBe('awaiting_owner');
  // the owner presses Post it
  api.calls.length = 0;
  await press(ids[0] ?? '', where, cardTs(task));
  expect(api.of('POST', /\/callback$/)).toHaveLength(1); // the press is acknowledged
  const posts = sent(OTHER);
  expect(posts).toHaveLength(1);
  const post = posts[0]?.[1] ?? {};
  expect(body(post)).toContain('Release 4.2 is out. **Thanks** all!');
  expect(post['message_reference']).toBeUndefined(); // a new message in the channel, not a reply
  const edited = api.of('PATCH').find(([, r]) => r.endsWith(`/${cardTs(task)}`));
  expect(body(edited?.[2])).toContain('Posting');
  expect(edited?.[2]?.['components']).toEqual([]);
  expect(everything()).toContain('Message posted in #random');
  expect(itemOf(task).state).toBe('sent');
});

test('only the owner can press the buttons', async () => {
  const task = await aTask();
  await sendItem(task, { to: '#random', text: 'Hello team' });
  api.calls.length = 0;
  await press(`post_send|${keyOf(task)}`, task.thread_ts, cardTs(task), STRANGER);
  expect(sent()).toEqual([]);
  expect(itemOf(task).state).toBe('awaiting_owner');
});

test('a channel the bot cannot write in is refused in the preview thread', async () => {
  const task = await aTask();
  api.lock(OTHER);
  await dc.forgetChannels();
  await sendItem(task, { to: '#random', text: 'Hello' });
  const it = itemOf(task);
  expect(it.state).toBe('refused');
  expect(it.note).toContain('I am not in');
  expect(buttons(cardAt(task), cardTs(task))).toEqual([]);
});

test('a DM to someone who shares no server with the bot fails with a clear message', async () => {
  const task = await aTask();
  await say('hello all', { channel: SERVER, by: ALI }); // Ali is known (he wrote in the server)
  api.fail('POST', /users\/@me\/channels/, apiError(403, 50007, 'Cannot send messages to this user'));
  await sendItem(task, { to: 'Ali', text: 'Lunch at 1?' });
  const preview = sent(cardAt(task)).find(([, b]) => body(b).includes('by DM'))?.[1] ?? {};
  expect(body(preview)).toContain(`To <@${ALI.id}> by DM`);
  api.calls.length = 0;
  await press(`post_send|${keyOf(task)}`, cardAt(task), cardTs(task));
  expect(sent(dmOf(ALI))).toEqual([]);
  const it = itemOf(task);
  expect(it.state).toBe('failed');
  expect(it.note).toContain("couldn't send it to Ali by DM");
  expect(it.note).toContain("can't message them");
});

test('a DM goes out when Discord opens it', async () => {
  const task = await aTask();
  await say('hello all', { channel: SERVER, by: ALI });
  api.calls.length = 0;
  await sendItem(task, { to: ['Ali'], text: 'Lunch at 1?' });
  await press(`post_send|${keyOf(task)}`, task.thread_ts, cardTs(task));
  const dms = sent(dmOf(ALI));
  expect(dms).toHaveLength(1);
  expect(body(dms[0]?.[1])).toContain('Lunch at 1?');
  expect(dms[0]?.[1]['message_reference']).toBeUndefined();
  expect(everything()).toContain('sent to Ali by DM');
});

test('a post where the task lives goes out without asking', async () => {
  agent();
  await say(`${BOT} announce lunch`, { channel: SERVER });
  const [, task] = onlyTask();
  api.calls.length = 0;
  await sendItem(task, { to: SERVER, text: 'Lunch is ready' });
  const p = sent(GENERAL)[0]?.[1] ?? {}; // the post, then the note that it went out
  expect(p['message_reference']).toBeUndefined(); // a new message in the channel, not in the thread
  expect(body(p)).toContain('Lunch is ready');
  expect(itemOf(task).state).toBe('sent');
});

// --- button polls --------------------------------------------------------------------------------------------------

async function startPoll(task: Task, extra: Json = {}): Promise<Poll> {
  const closes = new Date(Date.now() + 86400_000).toISOString();
  await sendItem(task, {
    to: '#random',
    poll: { question: 'Where to eat?', options: ['Thai', 'Pizza', 'Tacos'], closes, ...extra },
  });
  expect(everything()).toContain('Where to eat?');
  expect(everything()).toContain('Nothing has been posted yet');
  api.calls.length = 0;
  await press(`post_send|${keyOf(task)}`, task.thread_ts, cardTs(task));
  const ids = Object.keys(state.polls);
  expect(ids).toHaveLength(1);
  return got(state.polls[ids[0] ?? ''], 'poll');
}

async function votes(poll: Poll, who: typeof FRIEND, i: number): Promise<void> {
  await press(`poll_vote_${i}|${poll.id}:${i}`, OTHER, poll.ts, who);
}

test('a button poll in a channel counts votes and closes', async () => {
  const task = await aTask();
  const poll = await startPoll(task);
  const inChannel = sent(OTHER);
  expect(inChannel).toHaveLength(1);
  expect(body(inChannel[0]?.[1])).toContain('Where to eat?');
  expect(labels(api.in(OTHER).find((m) => m['id'] === poll.ts) ?? {})).toEqual(['Thai', 'Pizza', 'Tacos']);
  expect(buttons(OTHER, poll.ts)).toEqual([0, 1, 2].map((i) => `poll_vote_${i}|${poll.id}:${i}`));
  // a separate close button goes to the owner's DM (the task lives in the channel), not to the channel
  const dm = raw(ownerDm());
  const close = api.in(dm).find((m) => String(m['content']).includes('Where to eat?') && labels(m).length);
  expect(close).toBeTruthy();
  expect(String(close?.['content'])).toContain('in #random');
  const closeId = String(close?.['id']);
  expect(buttons(dm, closeId)[0]).toStartWith('poll_close');
  // two people vote; counts are edited in place
  api.calls.length = 0;
  await votes(poll, STRANGER, 0);
  await votes(poll, FRIEND, 0);
  await votes(poll, FRIEND, 1);
  const edit = api.of('PATCH').at(-1);
  expect(edit?.[1]).toBe(`/channels/${OTHER}/messages/${poll.ts}`);
  const text = body(edit?.[2]);
  for (const w of ['Thai', '1 vote', 'Mallory', 'Alex']) expect(text).toContain(w);
  expect(buttons(OTHER, poll.ts)).toHaveLength(3); // still open: buttons stay
  expect(polls.counts(poll)).toEqual([1, 1, 0]); // single choice: Alex's second tap moved the vote
  // only the owner closes it, from the button in the thread
  api.calls.length = 0;
  await press(`poll_close|${poll.id}`, dm, closeId, STRANGER);
  expect(poll.state).toBe('open');
  await press(`poll_close|${poll.id}`, dm, closeId);
  expect(state.polls[poll.id]?.state).toBe('closed');
  const final = api.of('PATCH').findLast(([, r]) => r.startsWith(`/channels/${OTHER}/`));
  expect(final?.[2]?.['components']).toEqual([]);
  expect(body(final?.[2])).toContain('closed');
  const result = sent(OTHER).at(-1)?.[1] ?? {};
  expect(body(result)).toMatch(/wins|tie/);
  expect((result['message_reference'] as { message_id: string }).message_id).toBe(poll.ts); // under the poll
  const own = api.of('PATCH').findLast(([, r]) => r.endsWith(`/${closeId}`));
  expect(body(own?.[2])).toContain('Poll closed');
});

test('a vote on a poll the bot no longer knows is ignored', async () => {
  await aTask();
  const stale = String(api.in(GENERAL)[0]?.['id']);
  await press('poll_vote_0|deadbeef:0', GENERAL, stale, STRANGER);
  expect(sent()).toEqual([]);
  expect(api.of('PATCH')).toEqual([]);
});

test('a long poll button value survives the 100 character limit', async () => {
  const task = await aTask();
  const poll = await startPoll(task, { options: ['A'.repeat(90), 'B'.repeat(90)] });
  const data = buttons(OTHER, poll.ts);
  expect(data).toHaveLength(2);
  for (const d of data) expect(d.length).toBeLessThanOrEqual(100);
  const before = polls.voters(poll);
  api.calls.length = 0;
  await press(data[1] ?? '', OTHER, poll.ts, STRANGER);
  const after = got(state.polls[poll.id], 'poll');
  expect(polls.counts(after)).toEqual([0, 1]);
  expect(polls.voters(after)).toBe(before + 1);
});

// --- hub asks ------------------------------------------------------------------------------------------------------

test('a hub ask starts in a message of the owner DM', async () => {
  const t3log = agent();
  await asks.take('a1', {
    type: 'task',
    text: 'Remind the team about the offsite on Friday',
    channel: SERVER,
    review: true,
  });
  const head = sent(raw(ownerDm()))[0]?.[1] ?? {};
  expect(body(head)).toContain('From the hub');
  expect(body(head)).toContain('You see the post here before it goes out.');
  const [k, task] = onlyTask();
  const headTs = String(api.in(raw(ownerDm()))[0]?.['id']);
  expect(k).toBe(`${ownerDm()}:${headTs}`); // a DM has no threads: the head message roots the chain
  expect(task.preview).toBe(true);
  expect(api.of('POST', /threads$/)).toEqual([]);
  expect(t3log.started).toHaveLength(1);
  expect(t3log.started[0]?.[2]).toContain('Remind the team about the offsite');
  // the owner answers as a reply to it: the same task continues
  api.calls.length = 0;
  await say('make it friendlier', { reply: headTs });
  expect(t3log.sent.at(-1)).toEqual(['T_1', 'make it friendlier']);
  expect(t3log.started).toHaveLength(1);
});

test('a hub ask without review says it goes out without asking', async () => {
  agent();
  await asks.take('a2', { type: 'task', text: 'Say hi', channel: '', review: false });
  expect(everything()).toContain('It goes out without asking you.');
});

test('a hub ask that T3 cannot start is reported', async () => {
  agent();
  spyOn(t3, 'startThread').mockResolvedValue([null, 'no capacity']);
  await asks.take('a3', { type: 'task', text: 'Say hi', channel: '', review: true });
  expect(everything()).toContain("couldn't start on it: no capacity");
  expect(state.tasks).toEqual({});
});

test('a hub ask when Discord refuses the message starts nothing', async () => {
  const t3log = agent();
  api.fail(
    'POST',
    new RegExp(`/channels/${raw(ownerDm())}/messages$`),
    apiError(403, 50007, 'Cannot send messages to this user'),
  );
  await asks.take('a4', { type: 'task', text: 'Say hi', channel: '', review: true });
  expect(state.tasks).toEqual({});
  expect(t3log.started).toEqual([]);
});

// --- product-update drafts -----------------------------------------------------------------------------------------

const KEY = '2026-11-01';

function draft(): string {
  agent();
  const d = join(drafts.draftsFolder(), KEY);
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
  drafts.refused.clear();
  return d;
}

function write(d: string, text: string, revision: number, images: string[] = ['shot.png']): void {
  writeFileSync(join(d, 'update.md'), text);
  for (const name of images) writeFileSync(join(d, name), 'png-bytes');
  const ready = join(d, 'ready.json');
  writeFileSync(ready, JSON.stringify({ title: 'Weekly', revision }));
  const at = Date.now() / 1000 + 100 + revision;
  utimesSync(ready, at, at);
}

// The message with buttons the bot last sent in the owner's DM.
function prompt(): [Json, string] {
  const dm = raw(ownerDm());
  const m = api.in(dm).findLast((x) => x['components'] && (x['components'] as unknown[]).length) ?? {};
  return [m, String(m['id'])];
}

function labels(m: Json): string[] {
  return ((m['components'] as { components: { label: string }[] }[] | undefined) ?? []).flatMap((r) =>
    r.components.map((b) => b.label),
  );
}

// The posts with files: [channel, content, [name, text] of each file].
function uploads(): [string, string, [string, string][]][] {
  const text = new TextDecoder();
  return api
    .posted()
    .filter(([, , files]) => files?.length)
    .map(([c, b, files]) => [c, body(b), (files ?? []).map((f): [string, string] => [f.name, text.decode(f.data)])]);
}

test('a draft is previewed in the owner DM, posted, and then revised in place', async () => {
  const d = draft();
  write(d, '**News**\n\n![Live wall](shot.png)\n\n- Seeds history\n- Faster search', 1);
  await drafts.tick();
  const dm = raw(ownerDm());
  let up = uploads();
  expect(up).toHaveLength(1);
  expect(up[0]?.[0]).toBe(dm);
  expect(up[0]?.[2]).toEqual([['shot.png', 'png-bytes']]);
  expect(up[0]?.[1]).toContain('**News**');
  expect(up[0]?.[1]).not.toContain('![');
  let [promptMsg, lastId] = prompt();
  expect(labels(promptMsg)).toEqual(['Post to the channel', 'Discard']);
  expect(body(promptMsg)).toContain(`Draft for <#${OTHER}>`);
  const st = (): NonNullable<(typeof state.drafts)[string]> => got(state.drafts[KEY], 'draft');
  expect(st().status).toBe('pending');
  // Post: the same file with the same words goes to the product updates channel
  api.calls.length = 0;
  await press(`draft_post|${KEY}`, dm, lastId);
  up = uploads();
  expect(up).toHaveLength(1);
  expect(up[0]?.[0]).toBe(OTHER);
  expect(up[0]?.[1]).toContain('**News**');
  expect(st().status).toBe('posted');
  expect(st().posted?.channel).toBe(UPDATES);
  const postedTs = String(st().posted?.ts);
  expect(postedTs).toBe(String(api.in(OTHER)[0]?.['id']));
  expect(api.of('PATCH').some(([, , b]) => body(b).includes(`Posted to <#${OTHER}>`))).toBe(true);
  expect(body(api.of('PATCH').at(-1)?.[2])).toContain(`Sent to <#${OTHER}>`); // the head says it too
  // the owner replies to the draft: a revision starts, then the words of the posted message are edited
  api.calls.length = 0;
  await say('shorter please', { reply: lastId });
  expect(st().status).toBe('revising');
  write(d, '**News**\n\n- Faster search only', 2);
  await drafts.tick();
  expect(st().status).toBe('editing');
  [promptMsg, lastId] = prompt();
  expect(labels(promptMsg)).toEqual(['Update the post', 'Keep it as it is']);
  api.calls.length = 0;
  await press(`draft_post|${KEY}`, dm, lastId);
  const edit = api.of('PATCH').find(([, r]) => r === `/channels/${OTHER}/messages/${postedTs}`);
  expect(body(edit?.[2])).toContain('Faster search only');
  expect(body(edit?.[2])).not.toContain('Seeds history');
  expect(uploads().filter(([c]) => c === OTHER)).toEqual([]); // nothing re-posted
  expect(st().status).toBe('posted');
  expect(api.of('PATCH').some(([, , b]) => body(b).includes(`Updated the post in <#${OTHER}>`))).toBe(true);
});

test('a lost posted message id is looked up with findUpload', async () => {
  const d = draft();
  write(d, 'First', 1);
  await drafts.tick();
  const dm = raw(ownerDm());
  let [, lastId] = prompt();
  await press(`draft_post|${KEY}`, dm, lastId);
  const st = got(state.drafts[KEY], 'draft');
  if (!st.posted) throw new Error('not posted');
  const real = st.posted.ts;
  st.posted.ts = null;
  st.status = 'revising';
  write(d, 'Second', 2);
  await drafts.tick();
  [, lastId] = prompt();
  api.calls.length = 0;
  await press(`draft_post|${KEY}`, dm, lastId);
  const edit = api.of('PATCH').find(([, r]) => r.startsWith(`/channels/${OTHER}/messages/`));
  expect(edit?.[1]).toBe(`/channels/${OTHER}/messages/${real}`);
});

test('a discarded draft posts nothing', async () => {
  const d = draft();
  write(d, 'First', 1);
  await drafts.tick();
  const [, lastId] = prompt();
  api.calls.length = 0;
  await press(`draft_discard|${KEY}`, raw(ownerDm()), lastId);
  expect(sent(OTHER)).toEqual([]);
  expect(api.of('PATCH').some(([, , b]) => body(b).includes('Discarded'))).toBe(true);
  expect(body(api.of('PATCH').at(-1)?.[2])).toContain('Declined'); // the head says it too
});

test('a draft with a video goes out as an attachment', async () => {
  const d = draft();
  write(d, 'With a clip', 1, ['demo.mp4']);
  await drafts.tick();
  const up = uploads();
  expect(up).toHaveLength(1);
  expect(up[0]?.[2][0]?.[0]).toBe('demo.mp4');
  expect(up[0]?.[1]).toBe('With a clip');
});

test('a refused upload is not reported as posted', async () => {
  const d = draft();
  write(d, 'First', 1);
  await drafts.tick();
  const [, lastId] = prompt();
  api.lock(OTHER);
  api.calls.length = 0;
  await press(`draft_post|${KEY}`, raw(ownerDm()), lastId);
  expect(state.drafts[KEY]?.status).toBe('pending'); // still waiting: the owner can tap again
  expect(everything()).toContain('Posting failed');
  expect(everything()).not.toContain('Posted to');
});
