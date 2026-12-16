// Scenarios 5-8: messages to a channel and DMs, button polls, hub asks, product-update drafts.
import {
  GROUP,
  OWNER,
  agent,
  agentSends,
  api,
  body,
  everything,
  feed,
  fresh,
  got,
  joinGroup,
  say,
  sent,
  tg,
  topicOf,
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
import { apiError, callback, group, message, priv, user } from '@agentlab/platform/chat/telegram/fake';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const ALI = user(4004, 'Ali', 'Khan');
const UPDATES = group(-100555, 'Updates');

function onlyTask(): [string, Task] {
  const all = Object.entries(state.tasks);
  expect(all).toHaveLength(1);
  return got(all[0], 'task');
}

test('a message of the longest size the agent can send reaches Telegram whole', async () => {
  const t = await aTask();
  const text = longText(MESSAGE_MAX);
  await agentSends(t, [{ type: 'message', to: 'thread', text }]);
  const shown = everything(api);
  expect(shown).toContain('line 0 ');
  expect(shown).toContain(text.split('\n').at(-1) ?? '?');
});

test('a text that stops partway returns its first message and says how far it got', async () => {
  await aTask();
  api.fail['sendRichMessage'] = [null, apiError(403, 'Forbidden: the bot was blocked')]; // the second message is refused
  const ts = await tg.post(OWNER, null, 'x', { md: longText(40_000) });
  expect(ts).toBeTruthy(); // the first message is out: nothing sends it again
  expect(tg.lastError()).toMatch(/^only 1 of 2 messages were sent: /);
  expect(api.calls.filter(([m, p]) => m === 'sendRichMessage' && body(p).includes('line 0 '))).toHaveLength(1);
});

interface Button {
  text: string;
  callback_data: string;
}

function keyboard(params: Json): Button[] {
  const markup = (params['reply_markup'] ?? {}) as { inline_keyboard?: Button[][] };
  return (markup.inline_keyboard ?? []).flat();
}

// The conftest's task fixture: the owner's task, in a group the bot is in.
async function aTask(): Promise<Task> {
  agent();
  await joinGroup(GROUP);
  await say('please post the release note to the team');
  const [, t] = onlyTask();
  api.calls.length = 0;
  return t;
}

// The agent drops a message item in its outbox and the outbox takes it.
async function sendItem(task: Task, item: Json): Promise<void> {
  await agentSends(task, [{ type: 'message', ...item }]);
}

function itemOf(task: Task): Item {
  const it = ledger.items(task).at(-1);
  if (!it) throw new Error('no item');
  return it;
}

function cardTs(task: Task): number {
  return Number(itemOf(task).card?.ts);
}

// --- 5. messages to a channel or people: preview with buttons in the owner's chat, then out ----------------------

test('a post is previewed with buttons, then sent to the group when posted', async () => {
  const task = await aTask();
  await sendItem(task, { to: '#Team', text: 'Release 4.2 is out. **Thanks** all!' });
  const all = sent(api);
  expect(all).toHaveLength(1);
  const preview = all[0]?.[1] ?? {};
  expect(preview['chat_id']).toBe(Number(OWNER));
  expect(preview['message_thread_id']).toBe(Number(task.thread_ts));
  expect(body(preview)).toContain('To #Team');
  expect(body(preview)).toContain('Release 4.2 is out');
  expect(keyboard(preview).map((b) => b.text)).toEqual(['Post it', "Don't post"]);
  for (const b of keyboard(preview)) {
    expect(b.callback_data).toContain('|');
    expect(Buffer.byteLength(b.callback_data)).toBeLessThanOrEqual(64);
  }
  expect(sent(api, GROUP.id)).toEqual([]); // nothing posted yet
  expect(itemOf(task).state).toBe('awaiting_owner');
  // the owner presses Post it
  api.calls.length = 0;
  await feed(
    callback(keyboard(preview)[0]?.callback_data ?? '', { mid: cardTs(task), thread: Number(task.thread_ts) }),
  );
  expect(String(api.of('answerCallbackQuery')[0]?.['callback_query_id']).startsWith('cq')).toBe(true);
  const posts = sent(api, GROUP.id);
  expect(posts).toHaveLength(1);
  const post = posts[0]?.[1] ?? {};
  expect(body(post)).toContain('Release 4.2 is out. **Thanks** all!');
  expect('message_thread_id' in post).toBe(false);
  const edited = api.of('editMessageText').find((p) => p['message_id'] === cardTs(task));
  expect(body(edited ?? {})).toContain('Posting');
  expect(edited?.['reply_markup']).toEqual({ inline_keyboard: [] });
  expect(everything(api)).toContain('Message posted in #Team');
  expect(itemOf(task).state).toBe('sent');
});

test('skip does not post', async () => {
  const task = await aTask();
  await sendItem(task, { to: String(GROUP.id), text: 'Hello team' });
  api.calls.length = 0;
  await feed(callback(`post_skip|${keyOf(task)}`, { mid: cardTs(task), thread: Number(task.thread_ts) }));
  expect(sent(api, GROUP.id)).toEqual([]);
  expect(body(api.of('editMessageText')[0] ?? {})).toContain('Not posted');
  expect(itemOf(task).state).toBe('rejected');
});

test('only the owner can press the buttons', async () => {
  const task = await aTask();
  await sendItem(task, { to: '#Team', text: 'Hello team' });
  api.calls.length = 0;
  await feed(callback(`post_send|${keyOf(task)}`, { mid: cardTs(task), frm: user(2002, 'Mallory') }));
  expect(sent(api)).toEqual([]);
  expect(itemOf(task).state).toBe('awaiting_owner');
});

test('a channel the bot is not in is refused in the preview thread', async () => {
  const task = await aTask();
  await sendItem(task, { to: '#-100999', text: 'Hello' });
  const it = itemOf(task);
  expect(it.state).toBe('refused');
  expect(it.note).toContain('I am not in');
  expect(keyboard(sent(api).at(-1)?.[1] ?? {})).toEqual([]);
});

test('a DM to someone who never started the bot fails with a clear message', async () => {
  const task = await aTask();
  await say('hello all', { chat: GROUP, frm: ALI }); // Ali is known (he wrote in the group) but never started the bot
  api.fail['getChat'] = [apiError(400, 'Bad Request: chat not found')];
  await sendItem(task, { to: 'Ali', text: 'Lunch at 1?' });
  const all = sent(api);
  expect(all).toHaveLength(1);
  const preview = all[0]?.[1] ?? {};
  expect(body(preview)).toContain('To [Ali Khan](tg://user?id=4004) by DM');
  expect(keyboard(preview).map((b) => b.text)).toEqual(['Send it', "Don't send"]);
  api.calls.length = 0;
  await feed(callback(keyboard(preview)[0]?.callback_data ?? '', { mid: cardTs(task) }));
  expect(sent(api).filter(([, p]) => p['chat_id'] === 4004)).toEqual([]);
  const it = itemOf(task);
  expect(it.state).toBe('failed');
  expect(it.note).toContain("couldn't send it to Ali Khan by DM");
  expect(it.note).toContain("hasn't started the bot in Telegram yet");
});

test('a DM goes out once the person has started the bot', async () => {
  const task = await aTask();
  await say('hello all', { chat: GROUP, frm: ALI }); // a colleague: seen in the group the owner added the bot to
  await say('/start', { chat: priv(4004), frm: ALI });
  api.calls.length = 0;
  await sendItem(task, { to: ['Ali'], text: 'Lunch at 1?' });
  await feed(callback(`post_send|${keyOf(task)}`, { mid: cardTs(task), thread: Number(task.thread_ts) }));
  const dms = sent(api, 4004);
  expect(dms).toHaveLength(1);
  expect(body(dms[0]?.[1] ?? {})).toContain('Lunch at 1?');
  expect('message_thread_id' in (dms[0]?.[1] ?? {})).toBe(false);
  expect(everything(api)).toContain('sent to Ali Khan by DM');
});

test('a post where the task lives goes out without asking', async () => {
  agent();
  await joinGroup(GROUP);
  const mid = await say('@companion_bot announce lunch', { chat: GROUP });
  const [, task] = onlyTask();
  api.calls.length = 0;
  await sendItem(task, { to: '-100777', text: 'Lunch is ready' });
  const p = sent(api, GROUP.id)[0]?.[1] ?? {}; // the post, then the note that it went out
  expect('reply_parameters' in p).toBe(false); // a new message in the group, not a reply
  expect('message_thread_id' in p).toBe(false);
  expect(mid).toBeTruthy();
  expect(body(p)).toContain('Lunch is ready');
  expect(itemOf(task).state).toBe('sent');
});

// --- 6. button polls -----------------------------------------------------------------------------------------------

async function startPoll(task: Task, extra: Json = {}): Promise<Poll> {
  const closes = new Date(Date.now() + 86400_000).toISOString();
  await sendItem(task, {
    to: '#Team',
    poll: { question: 'Where to eat?', options: ['Thai', 'Pizza', 'Tacos'], closes, ...extra },
  });
  expect(everything(api)).toContain('Where to eat?');
  expect(everything(api)).toContain('Nothing has been posted yet');
  api.calls.length = 0;
  await feed(callback(`post_send|${keyOf(task)}`, { mid: cardTs(task), thread: Number(task.thread_ts) }));
  const ids = Object.keys(state.polls);
  expect(ids).toHaveLength(1);
  return got(state.polls[ids[0] ?? ''], 'poll');
}

async function votes(poll: Poll, who: Json, i: number): Promise<void> {
  await feed(callback(`poll_vote_${i}|${poll.id}:${i}`, { mid: Number(poll.ts), chat: GROUP, frm: who }));
}

test('a button poll in a group counts votes and closes', async () => {
  const task = await aTask();
  const poll = await startPoll(task);
  const inGroup = sent(api, GROUP.id);
  expect(inGroup).toHaveLength(1);
  const [m, p] = inGroup[0] ?? ['', {}];
  expect(m).toBe('sendRichMessage');
  expect(body(p)).toContain('Where to eat?');
  expect(keyboard(p).map((b) => b.text)).toEqual(['Thai', 'Pizza', 'Tacos']);
  expect(keyboard(p).map((b) => b.callback_data)).toEqual([0, 1, 2].map((i) => `poll_vote_${i}|${poll.id}:${i}`));
  // a separate close button goes to the owner's own chat, not the group
  const closes = sent(api, Number(OWNER))
    .map(([, q]) => q)
    .filter((q) => keyboard(q)[0]?.callback_data.startsWith('poll_close'));
  expect(closes).toHaveLength(1);
  const close = closes[0] ?? {};
  expect(body(close)).toContain('Where to eat?');
  expect(body(close)).toContain('in #Team');
  expect(close['message_thread_id']).toBe(Number(task.thread_ts));
  const closeId = api.lastId(OWNER); // the close button is the last message sent to the owner
  // two people vote; counts are edited in place
  api.calls.length = 0;
  await votes(poll, user(2002, 'Mallory'), 0);
  await votes(poll, user(3003, 'Alex'), 0);
  await votes(poll, user(3003, 'Alex'), 1);
  const edit = api.of('editMessageText').at(-1) ?? {};
  expect(edit['chat_id']).toBe(GROUP.id);
  expect(edit['message_id']).toBe(Number(poll.ts));
  const text = body(edit);
  for (const w of ['Thai', '1 vote', 'Mallory', 'Alex']) expect(text).toContain(w);
  expect(keyboard(edit)).toHaveLength(3); // still open: buttons stay
  expect(polls.counts(poll)).toEqual([1, 1, 0]); // single choice: Alex's second tap moved his vote
  // only the owner closes it, from the button in their chat
  api.calls.length = 0;
  await feed(callback(`poll_close|${poll.id}`, { mid: closeId, frm: user(2002, 'Mallory') }));
  expect(poll.state).toBe('open');
  await feed(callback(`poll_close|${poll.id}`, { mid: closeId }));
  expect(state.polls[poll.id]?.state).toBe('closed');
  const final = api.of('editMessageText').findLast((q) => q['chat_id'] === GROUP.id) ?? {};
  expect(keyboard(final)).toEqual([]);
  expect(body(final)).toContain('closed');
  const result = sent(api, GROUP.id).at(-1)?.[1] ?? {};
  expect(body(result)).toMatch(/wins|tie/);
  expect((result['reply_parameters'] as { message_id: number }).message_id).toBe(Number(poll.ts)); // under the poll
  const ownerEdit = api.of('editMessageText').findLast((q) => q['chat_id'] === Number(OWNER)) ?? {};
  expect(ownerEdit['message_id']).toBe(closeId);
  expect(body(ownerEdit)).toContain('Poll closed');
});

test('a poll closes by itself when its time is up', async () => {
  const task = await aTask();
  const poll = await startPoll(task);
  await votes(poll, user(2002, 'Mallory'), 2);
  poll.closes = Date.now() - 1000;
  api.calls.length = 0;
  await polls.tick();
  expect(state.polls[poll.id]?.state).toBe('closed');
  expect(everything(api)).toContain('Tacos');
  expect(everything(api)).toContain('wins');
});

test('a vote on a poll the bot no longer knows is ignored', async () => {
  await aTask();
  await feed(callback('poll_vote_0|deadbeef:0', { mid: 5, chat: GROUP, frm: user(2002) }));
  expect(sent(api)).toEqual([]);
  expect(api.of('editMessageText')).toEqual([]);
});

test('a long poll button value survives the 64 byte limit', async () => {
  const task = await aTask();
  const poll = await startPoll(task, { options: ['A'.repeat(70), 'B'.repeat(70)] });
  const inGroup = sent(api, GROUP.id);
  expect(inGroup).toHaveLength(1);
  const data = keyboard(inGroup[0]?.[1] ?? {}).map((b) => b.callback_data);
  for (const d of data) expect(Buffer.byteLength(d)).toBeLessThanOrEqual(64);
  const before = polls.voters(poll);
  api.calls.length = 0;
  await feed(callback(data[1] ?? '', { mid: Number(poll.ts), chat: GROUP, frm: user(2002, 'Mallory') }));
  expect(polls.counts(got(state.polls[poll.id]))).toEqual([0, 1]);
  expect(polls.voters(got(state.polls[poll.id]))).toBe(before + 1);
});

// --- 7. hub asks (the hub's ask call, contracts' hubCompanion.ask, replaces asks/<name>.json) -------------------

test('a hub ask starts in a new topic', async () => {
  const t3log = agent();
  await joinGroup(GROUP);
  await asks.take('a1', {
    type: 'task',
    text: 'Remind the team about the offsite on Friday',
    channel: '-100777',
    review: true,
  });
  const topics = api.of('createForumTopic');
  expect(topics).toHaveLength(1);
  expect(topics[0]?.['chat_id']).toBe(Number(OWNER));
  expect(String(topics[0]?.['name'])).toContain('Remind the team');
  const tid = topicOf(api);
  const head = sent(api)[0]?.[1] ?? {};
  expect(head['message_thread_id']).toBe(Number(tid));
  expect(body(head)).toContain('From the hub');
  expect(body(head)).toContain('for #Team');
  expect(body(head)).toContain('You see the post here before it goes out.');
  const [k, task] = onlyTask();
  expect(k).toBe(`${OWNER}:${tid}`);
  expect(task.preview).toBe(true);
  expect(t3log.started).toHaveLength(1);
  expect(t3log.started[0]?.[2]).toContain('Remind the team about the offsite');
  expect(t3log.started[0]?.[2]).toContain('-100777');
  // the owner answers inside the topic: the same task continues
  api.calls.length = 0;
  await feed(message('make it friendlier', { chat: priv(), message_thread_id: Number(tid) }));
  expect(t3log.sent.at(-1)).toEqual(['T_1', 'make it friendlier']);
  expect(t3log.started).toHaveLength(1);
});

test('a hub ask without review says it goes out without asking', async () => {
  agent();
  await asks.take('a2', { type: 'task', text: 'Say hi', channel: '', review: false });
  expect(everything(api)).toContain('It goes out without asking you.');
});

test('a hub ask that T3 cannot start is reported', async () => {
  agent();
  spyOn(t3, 'startThread').mockResolvedValue([null, 'no capacity']);
  await asks.take('a3', { type: 'task', text: 'Say hi', channel: '', review: true });
  expect(everything(api)).toContain("couldn't start on it: no capacity");
  expect(state.tasks).toEqual({});
});

test('a hub ask when Telegram refuses the message is reported to the hub', async () => {
  const t3log = agent();
  api.fail['sendRichMessage'] = [apiError(403, 'Forbidden: bot was blocked by the user')];
  api.fail['createForumTopic'] = [];
  await asks.take('a4', { type: 'task', text: 'Say hi', channel: '', review: true });
  expect(state.tasks).toEqual({});
  expect(t3log.started).toEqual([]);
});

// --- 8. product-update drafts --------------------------------------------------------------------------------------

const KEY = '2026-11-01';

async function draft(): Promise<string> {
  agent();
  await joinGroup(UPDATES);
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

function buttonsOf(): [Json, number] {
  const m = sent(api, Number(OWNER))
    .map(([, p]) => p)
    .filter((p) => keyboard(p).length);
  return [m.at(-1) ?? {}, api.lastId(OWNER)];
}

// [params, files as [name, text]] of each call of a method.
function callsOf(method: string): [Json, Record<string, [string, string]>][] {
  const text = new TextDecoder();
  return api.calls
    .filter(([m]) => m === method)
    .map(([, p, files]) => [
      p,
      Object.fromEntries(Object.entries(files ?? {}).map(([k, [n, d]]) => [k, [n, text.decode(d)]])),
    ]);
}

test('a draft is previewed in a topic, posted, and then revised in place', async () => {
  const d = await draft();
  write(d, '**News**\n\n![Live wall](shot.png)\n\n- Seeds history\n- Faster search', 1);
  await drafts.tick();
  const topics = api.of('createForumTopic');
  expect(topics).toHaveLength(1);
  expect(String(topics[0]?.['name'])).toContain('Product update: Weekly');
  const tid = Number(topicOf(api));
  let photos = callsOf('sendPhoto');
  expect(photos).toHaveLength(1);
  let [photo] = photos[0] ?? [{}, {}];
  const files = photos[0]?.[1] ?? {};
  expect(photo['chat_id']).toBe(Number(OWNER));
  expect(photo['message_thread_id']).toBe(tid);
  expect(files['photo']).toEqual(['shot.png', 'png-bytes']);
  expect(photo['parse_mode']).toBe('HTML');
  expect(String(photo['caption'])).toContain('<b>News</b>');
  expect(String(photo['caption'])).not.toContain('![');
  let [promptMsg, lastId] = buttonsOf();
  expect(keyboard(promptMsg).map((b) => b.text)).toEqual(['Post to the channel', 'Discard']);
  expect(body(promptMsg)).toContain('Draft for #Updates');
  const st = () => state.drafts[KEY] ?? {};
  expect([st().thread, st().status]).toEqual([String(tid), 'pending']);
  // Post: the same photo with the same caption goes to the product updates channel
  api.calls.length = 0;
  await feed(callback(`draft_post|${KEY}`, { mid: lastId, chat: priv(), thread: tid }));
  photos = callsOf('sendPhoto');
  expect(photos).toHaveLength(1);
  [photo] = photos[0] ?? [{}, {}];
  expect(photo['chat_id']).toBe(-100555);
  expect(String(photo['caption'])).toContain('<b>News</b>');
  expect('message_thread_id' in photo).toBe(false);
  expect(st().status).toBe('posted');
  expect(st().posted?.channel).toBe('-100555');
  expect(st().posted?.files).toBeTruthy();
  const postedTs = Number(st().posted?.ts);
  expect(api.of('editMessageText').some((c) => body(c).includes('Posted to #Updates'))).toBe(true);
  expect(body(api.of('editMessageText').at(-1) ?? {})).toContain('Sent to #Updates'); // the head says it too
  // the owner replies in the topic: a revision starts, then the caption of the posted message is edited
  api.calls.length = 0;
  await feed(message('shorter please', { chat: priv(), message_thread_id: tid }));
  expect(st().status).toBe('revising');
  write(d, '**News**\n\n- Faster search only', 2);
  await drafts.tick();
  expect(st().status).toBe('editing');
  [promptMsg, lastId] = buttonsOf();
  expect(keyboard(promptMsg).map((b) => b.text)).toEqual(['Update the post', 'Keep it as it is']);
  api.calls.length = 0;
  await feed(callback(`draft_post|${KEY}`, { mid: lastId, chat: priv(), thread: tid }));
  const edits = api.of('editMessageCaption');
  expect(edits).toHaveLength(1);
  const edit = edits[0] ?? {};
  expect([edit['chat_id'], edit['message_id'], edit['parse_mode']]).toEqual([-100555, postedTs, 'HTML']);
  expect(String(edit['caption'])).toContain('Faster search only');
  expect(String(edit['caption'])).not.toContain('Seeds history');
  expect(callsOf('sendPhoto').filter(([p]) => p['chat_id'] === -100555)).toEqual([]); // nothing re-posted
  expect(st().status).toBe('posted');
  expect(api.of('editMessageText').some((c) => body(c).includes('Updated the post in #Updates'))).toBe(true);
});

test('a lost posted message id is looked up with findUpload', async () => {
  const d = await draft();
  write(d, 'First', 1);
  await drafts.tick();
  let [, lastId] = buttonsOf();
  await feed(callback(`draft_post|${KEY}`, { mid: lastId, chat: priv() }));
  const st = got(state.drafts[KEY], 'draft');
  if (!st.posted) throw new Error('not posted');
  const real = st.posted.ts;
  st.posted.ts = null;
  st.status = 'revising';
  write(d, 'Second', 2);
  await drafts.tick();
  [, lastId] = buttonsOf();
  api.calls.length = 0;
  await feed(callback(`draft_post|${KEY}`, { mid: lastId, chat: priv() }));
  const edits = api.of('editMessageCaption');
  expect(edits).toHaveLength(1);
  expect(edits[0]?.['message_id']).toBe(Number(real));
});

test('a discarded draft posts nothing', async () => {
  const d = await draft();
  write(d, 'First', 1);
  await drafts.tick();
  const [, lastId] = buttonsOf();
  api.calls.length = 0;
  await feed(callback(`draft_discard|${KEY}`, { mid: lastId, chat: priv() }));
  expect(sent(api, -100555)).toEqual([]);
  expect(api.of('editMessageText').some((c) => body(c).includes('Discarded'))).toBe(true);
  expect(body(api.of('editMessageText').at(-1) ?? {})).toContain('Declined'); // the head says it too
});

test('a draft with a video goes out as a video', async () => {
  const d = await draft();
  write(d, 'With a clip', 1, ['demo.mp4']);
  await drafts.tick();
  const videos = callsOf('sendVideo');
  expect(videos).toHaveLength(1);
  const [video, files] = videos[0] ?? [{}, {}];
  expect(video['message_thread_id']).toBeTruthy();
  expect(files['video']?.[0]).toBe('demo.mp4');
  expect(video['caption']).toBe('With a clip');
});

test('a refused upload is not reported as posted', async () => {
  const d = await draft();
  write(d, 'First', 1);
  await drafts.tick();
  const [, lastId] = buttonsOf();
  api.fail['sendPhoto'] = [apiError(403, 'Forbidden: bot is not a member of the channel chat')];
  api.fail['sendDocument'] = [apiError(403, 'Forbidden: bot is not a member of the channel chat')];
  api.calls.length = 0;
  await feed(callback(`draft_post|${KEY}`, { mid: lastId, chat: priv() }));
  expect(state.drafts[KEY]?.status).toBe('pending'); // still waiting: the owner can tap again
  expect(everything(api)).toContain('Posting failed');
  expect(everything(api)).not.toContain('Posted to');
});
