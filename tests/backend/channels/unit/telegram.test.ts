import { fresh, got } from '#tests/backend/support/companion/harness.ts';
import { companionFiles, companionSource } from '#tests/backend/support/companion/source.ts';
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { AGENT_FILES, NAME, config, log } from '#tests/backend/support/companion/env.ts';
import * as fmt from '@agentlab/platform/chat/telegram/format';
import { TelegramError } from '@agentlab/platform/chat/telegram/link';
import { RICH_LIMIT, RICH_MAX, CAPTION_LIMIT, TelegramTransport } from '@agentlab/platform/chat/telegram/transport';
import { cap } from '@agentlab/platform/chat/text';
import { settled, type Action, type Json, type Message } from '#backend/src/features/tasks/index.ts';
import * as text from '@agentlab/platform/chat/text';
import {
  BOT_ID,
  BOT_NAME,
  OWNER_ID,
  FakeStore,
  FakeTelegram,
  apiError,
  callback,
  edited,
  group,
  message,
  priv,
  user,
} from '@agentlab/platform/chat/telegram/fake';
import { channelContext } from '#backend/src/features/channels/utils/companion-context.ts';

const OWNER = String(OWNER_ID);
const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

let api: FakeTelegram;
let store: FakeStore;
let tg: TelegramTransport;
let inbox: Message[];
let changes: [string, string][];
let tmp: string;

function transport(fake: FakeTelegram, st: FakeStore): TelegramTransport {
  const t = new TelegramTransport(channelContext('telegram'), {
    call: fake.call,
    store: st,
    token: '123:SECRET-TOKEN',
    files: join(tmp, 'files'),
    groupWaitMs: 0,
    sleep: async () => {},
  });
  t.fetchBytes = fake.fetchBytes;
  return t;
}

beforeEach(async () => {
  await fresh();
  config.OWNERS.set('telegram', OWNER);
  tmp = mkdtempSync(join(tmpdir(), 'tg-test-'));
  api = new FakeTelegram();
  store = new FakeStore();
  tg = transport(api, store);
  await tg.connect();
  api.calls = [];
  inbox = [];
  tg.onMessage((m) => {
    inbox.push(m);
  });
  changes = [];
});

afterEach(async () => {
  await tg.close();
  config.OWNERS.delete('telegram');
  setSystemTime();
});

const feed = (u: Json): Promise<void> => tg.handleUpdate(u);

function file(name: string, data: string): string {
  const p = join(tmp, name);
  writeFileSync(p, data);
  return p;
}

// The owner adds the bot to a group: the group is trusted, and what is seen in it counts as colleagues.
async function addedByOwner(chat: Json): Promise<void> {
  await feed({ update_id: 1, my_chat_member: { chat, from: user(OWNER_ID), new_chat_member: { status: 'member' } } });
}

function watch(): void {
  tg.onChange((ch, ts) => changes.push([ch, ts]));
}

// --- connection ---------------------------------------------------------------------------------------------------

test('connect learns the bot and deletes the webhook', async () => {
  const fake = new FakeTelegram();
  const t = transport(fake, new FakeStore());
  expect(await t.connect()).toBe(`https://t.me/${BOT_NAME}`);
  // the owner's name is looked up (getChat) so that mentions and refusals can use it before they have written
  expect(fake.calls.map(([m]) => m)).toEqual(['getMe', 'deleteWebhook', 'getChat']);
  expect(fake.of('getChat')).toEqual([{ chat_id: OWNER_ID }]);
  expect(t.name(OWNER)).toBe('Sam');
  expect(t.botUser()).toBe(String(BOT_ID));
  expect([t.APP, t.ACTS_AS_OWNER, t.HISTORY, t.PUBLIC_BOT, t.TOPICS]).toEqual(['Telegram', false, false, true, true]);
});

test('check setup tells how to turn topics on', async () => {
  const fake = new FakeTelegram(false);
  const t = transport(fake, new FakeStore());
  expect(t.workspace()).toBe('');
  await t.connect();
  expect(t.workspace()).toBe(`https://t.me/${BOT_NAME}`);
  const problems = await t.checkSetup();
  expect(problems.length).toBe(1);
  const [problem, fix] = problems[0] ?? ['', ''];
  expect(problem.toLowerCase()).toContain('topics are off');
  expect(fix).toContain('topics for private chats in @BotFather');
  fake.topics = true;
  if (t.me) t.me.at = 0; // read again: @BotFather switched it on
  expect(await t.checkSetup()).toEqual([]);
  config.OWNERS.set('telegram', 'sam');
  expect((await t.checkSetup())[0]?.[0]).toContain('numeric');
});

test('making a transport does no network', () => {
  const fake = new FakeTelegram();
  transport(fake, new FakeStore());
  expect(fake.calls).toEqual([]);
});

// --- incoming messages --------------------------------------------------------------------------------------------

test('dm message', async () => {
  await feed(message('build the thing', { mid: 11 }));
  expect(inbox.length).toBe(1);
  const m = inbox[0] as Message;
  expect([m.channel, m.ts, m.thread, m.user, m.text]).toEqual([OWNER, '11', null, OWNER, 'build the thing']);
  expect([m.dm, m.mentioned, m.bot, m.files]).toEqual([true, false, false, []]);
  expect(m.native).toBeNull(); // only Slack-only code reads the transport's own event
  expect(tg.name(OWNER)).toBe('Sam');
});

test('topic message carries the topic', async () => {
  await feed(message('in topic', { mid: 12, message_thread_id: 9001, is_topic_message: true }));
  expect(inbox[0]?.thread).toBe('9001');
  // replying into that topic goes to message_thread_id, not a reply chain
  await tg.post(OWNER, '9001', 'ok');
  const sent = api.of('sendMessage')[0] as Json;
  expect(sent['message_thread_id']).toBe(9001);
  expect('reply_parameters' in sent).toBe(false);
});

test('group mention and reply chain', async () => {
  const g = group();
  await feed(message(`@${BOT_NAME} please look`, { chat: g, frm: user(5, 'Ali'), mid: 20 }));
  await feed(message('not for the bot', { chat: g, frm: user(5, 'Ali'), mid: 21 }));
  const replyToBot = { message_id: 22, chat: g, from: user(BOT_ID, 'Companion', '', null, true), text: 'hi' };
  await feed(message('and this', { chat: g, frm: user(5, 'Ali'), mid: 23, reply_to_message: replyToBot }));
  const [a, b, c] = inbox as [Message, Message, Message];
  expect([a.mentioned, a.text, a.raw_text.startsWith('@'), a.thread, a.dm]).toEqual([
    true,
    'please look',
    true,
    null,
    false,
  ]);
  expect(b.mentioned).toBe(false);
  expect([c.mentioned, c.thread]).toEqual([true, '22']);
});

test('reply chain root is followed', async () => {
  const g = group();
  await feed(message('root', { chat: g, mid: 30 }));
  await feed(message('r1', { chat: g, mid: 31, reply_to_message: { message_id: 30, chat: g } }));
  await feed(message('r2', { chat: g, mid: 32, reply_to_message: { message_id: 31, chat: g } }));
  expect(inbox.map((m) => m.thread)).toEqual([null, '30', '30']);
});

test('forum topic in a group', async () => {
  const g = group(-100123456, 'Team', null, true);
  const generalReply = { message_id: 1, chat: g, forum_topic_created: { name: 'x' } };
  await feed(
    message('hi', { chat: g, mid: 40, message_thread_id: 7, is_topic_message: true, reply_to_message: generalReply }),
  );
  expect(inbox[0]?.thread).toBe('7');
});

test('files are described and downloaded', async () => {
  const photo = [
    { file_id: 'small', file_unique_id: 'u1', width: 90, height: 90, file_size: 100 },
    { file_id: 'F1', file_unique_id: 'u2', width: 800, height: 600, file_size: 5000 },
  ];
  await feed(
    message(null, {
      mid: 50,
      photo,
      caption: 'screenshot',
      document: { file_id: 'D1', file_name: 'my report.pdf', file_size: 10 },
    }),
  );
  const files = inbox[0]?.files ?? [];
  expect(inbox[0]?.text).toBe('screenshot');
  expect(files.map((f) => f['file_id'])).toEqual(['F1', 'D1']);
  api.files['D1'] = enc('pdf');
  const paths = await tg.download(files, 'chat1');
  expect(paths).toEqual([`${AGENT_FILES}/chat1/photo_u2.jpg`, `${AGENT_FILES}/chat1/my_report.pdf`]);
  expect(readFileSync(join(tmp, 'files', 'chat1', 'my_report.pdf'), 'utf8')).toBe('pdf');
});

test('download skips files over 20 MB', async () => {
  const warned = spyOn(log, 'warn');
  api.fileSizes['BIG'] = 30 * 1024 * 1024;
  expect(await tg.download([{ file_id: 'BIG', name: 'big.bin' }], 'c')).toEqual([]);
  expect(warned).toHaveBeenCalled();
  expect(await tg.download([{ file_id: 'X', name: 'x', size: 21 * 1024 * 1024 }], 'c')).toEqual([]);
  expect(api.of('getFile')).toEqual([{ file_id: 'BIG' }]);
  warned.mockRestore();
});

test('album photos become one message', async () => {
  tg.groupWaitMs = 60_000;
  await feed(
    message(null, {
      mid: 60,
      photo: [{ file_id: 'a', file_unique_id: 'a', file_size: 1 }],
      media_group_id: 'g',
      caption: 'two shots',
    }),
  );
  await feed(
    message(null, { mid: 61, photo: [{ file_id: 'b', file_unique_id: 'b', file_size: 1 }], media_group_id: 'g' }),
  );
  const groups = [...tg.groups.values()];
  expect(groups.length).toBe(1);
  expect(groups[0]?.files.map((f) => f['file_id'])).toEqual(['a', 'b']);
  expect(groups[0]?.text).toBe('two shots');
  expect(inbox).toEqual([]);
});

test('own, duplicate, edited and /start messages are dropped', async () => {
  await feed(message('from me', { frm: user(BOT_ID, 'Companion', '', null, true), mid: 70 }));
  await feed(message('once', { mid: 71 }));
  await feed(message('once', { mid: 71 })); // a replayed update
  const edit = message('once, edited', { mid: 71 });
  await feed({ update_id: edit['update_id'], edited_message: edit['message'] });
  await feed(message('/start', { mid: 72 }));
  await feed({ update_id: 1, channel_post: { message_id: 1, chat: { id: -5, type: 'channel' }, text: 'x' } });
  expect(inbox.map((m) => m.text)).toEqual(['once']);
  expect(tg.logs.get(`${OWNER} `)?.at(-1)?.text).not.toBe('from me');
  expect(String(api.of('sendMessage')[0]?.['text'])).toStartWith('Hi, I am'); // the owner's /start is greeted
});

test('other bots are flagged', async () => {
  await feed(message('beep', { chat: group(), frm: user(9, 'Hook', '', null, true), mid: 80 }));
  expect(inbox[0]?.bot).toBe(true);
  expect(tg.colleagues()).toEqual([]); // bots are not colleagues
});

test('message mention markup is readable', async () => {
  await feed(message('x', { mid: 81, frm: user(42, 'Dana', 'Lee') }));
  expect(tg.readable('ping [Dana Lee](tg://user?id=42) now')).toBe('ping @Dana Lee now');
  // what the agent reads keeps the id, to write as "to"
  expect(tg.readable('ping [Dana Lee](tg://user?id=42) now', true)).toBe('ping @Dana Lee (42) now');
  expect(tg.mention('42')).toBe('[Dana Lee](tg://user?id=42)');
});

// --- people, places, links ----------------------------------------------------------------------------------------

test('people: findUser and colleagues', async () => {
  await addedByOwner(group());
  await feed(message('a', { chat: group(), frm: user(5, 'Ali', 'Example', 'ali_e'), mid: 90 }));
  await feed(message('b', { chat: group(), frm: user(6, 'Ali', 'Khan'), mid: 91 }));
  await feed(message('c', { frm: user(OWNER_ID), mid: 92 }));
  expect(tg.findUser('@ali_e')).toEqual(['5', '']);
  expect(tg.findUser('Ali Khan')).toEqual(['6', '']);
  expect(tg.findUser('12345')).toEqual(['12345', '']);
  expect(tg.findUser('[Ali](tg://user?id=77)')).toEqual(['77', '']);
  const [uid, why] = tg.findUser('ali');
  expect(uid).toBeNull();
  expect(why).toContain('matches 2');
  expect(why).toContain('Ali Example (5, @ali_e)'); // each match by the id to write and what tells them apart
  expect(why).toContain('Ali Khan (6)');
  expect(tg.findUser('ali', ['6'])).toEqual(['6', '']); // the one the task is about
  expect(tg.findUser('ali', ['6', '5'])[0]).toBeNull(); // two of them: not guessed
  expect(tg.findUser('nobody')[0]).toBeNull();
  expect((await tg.userByEmail('ali@example.test'))[1]).toBe(
    'Telegram does not look people up by email: use their name, @username or id.',
  );
  expect(tg.colleagues().map((c) => c.id)).toEqual(['5', '6']); // not the owner
});

test('channels and membership from updates', async () => {
  await addedByOwner(group(-1002, 'Zeta'));
  await addedByOwner(group(-1001, 'Alpha'));
  await feed(message('hi', { chat: group(-1002, 'Zeta'), mid: 100 }));
  await feed(message('hi', { chat: group(-1001, 'Alpha'), mid: 101 }));
  await feed({
    update_id: 5,
    my_chat_member: { chat: group(-1002, 'Zeta'), from: user(1), new_chat_member: { status: 'left' } },
  });
  expect(tg.channels()).toEqual([
    { id: '-1001', name: 'Alpha', member: true },
    { id: '-1002', name: 'Zeta', member: false },
  ]);
  expect([tg.botIn('-1001'), tg.botIn('-1002')]).toEqual([true, false]);
  expect([tg.channelName('-1001'), tg.channelName(OWNER)]).toEqual(['Alpha', '']);
  expect([tg.isDm(OWNER), tg.isDm('-1001')]).toEqual([true, false]);
  expect([tg.dmOwner(), tg.avatar()]).toEqual([OWNER, '']);
});

test('paired once the owner pressed Start', async () => {
  expect(tg.paired()).toBe(false); // connect looked the owner up, but they never wrote to the bot
  await feed(message('/start', { mid: 105 }));
  expect(tg.paired()).toBe(true);
});

test('openDm only after the person started the bot', async () => {
  expect(await tg.openDm(OWNER)).toBe(OWNER);
  await feed(message('hello', { frm: user(5, 'Ali'), chat: priv(5), mid: 110 }));
  expect(await tg.openDm('5')).toBe('5');
  api.fail['getChat'] = [apiError(400, 'Bad Request: chat not found')];
  expect(tg.openDm('6')).rejects.toThrow("hasn't started the bot");
});

test('links', async () => {
  await feed(message('hi', { mid: 120, message_thread_id: 9100 }));
  expect(tg.link(OWNER, '9100')).toBe(`https://t.me/${BOT_NAME}/9100`);
  expect(tg.link(OWNER, '120')).toBe(`https://t.me/${BOT_NAME}/9100`); // a message inside that topic
  expect(tg.link(OWNER, '555')).toBe('');
  await feed(message('hi', { chat: group(-1009876543210, 'Pub', 'pubgroup'), mid: 121 }));
  await feed(message('hi', { chat: group(-1005550001, 'Priv'), mid: 122 }));
  await feed(message('hi', { chat: { id: -77, type: 'group', title: 'Old' }, mid: 123 }));
  expect(tg.link('-1009876543210', '121')).toBe('https://t.me/pubgroup/121');
  expect(tg.link('-1005550001', '122')).toBe('https://t.me/c/5550001/122');
  expect(tg.link('-77', '123')).toBe('');
});

// --- threads ------------------------------------------------------------------------------------------------------

test('threadFor creates a topic in the private chat', async () => {
  const thread = await tg.threadFor(OWNER, '130', ':seedling: Fix the login bug');
  expect(thread).toBe('9000');
  expect(api.of('createForumTopic')).toEqual([{ chat_id: OWNER_ID, name: '🌱 Fix the login bug' }]);
  expect(tg.link(OWNER, thread)).toEndWith('/9000');
});

test('startThread posts the head inside the new topic', async () => {
  const [thread, ts] = await tg.startThread(OWNER, 'Review PR 12', 'Review PR 12', {
    md: '**Ready**',
    note: 'note',
    buttons: [['go', 'Go', 'x', 'primary']],
  });
  expect(thread).toBe('9000');
  const sent = api.of('sendRichMessage')[0] as Json;
  expect([sent['message_thread_id'], sent['chat_id']]).toEqual([9000, OWNER_ID]);
  expect(ts).toBe('101');
});

test('topics off falls back to reply chains', async () => {
  api.topics = false;
  if (tg.me) Object.assign(tg.me, { topics: false, at: 9e12 });
  expect(await tg.threadFor(OWNER, '140', 'title')).toBe('140');
  expect(api.of('createForumTopic')).toEqual([]);
  const [thread, ts] = await tg.startThread(OWNER, 'title', 'hello');
  expect([thread, ts]).toEqual(['101', '101']);
  await tg.post(OWNER, thread, 'again');
  expect(api.of('sendMessage').at(-1)?.['reply_parameters']).toEqual({
    message_id: 101,
    allow_sending_without_reply: true,
  });
});

test('topic creation failure falls back', async () => {
  api.fail['createForumTopic'] = [apiError(400, 'Bad Request: not a forum')];
  expect(await tg.threadFor(OWNER, '150', 'x')).toBe('150');
});

test('a group thread is the reply root', async () => {
  expect(await tg.threadFor('-1001', '160', 'x')).toBe('160');
  await tg.post('-1001', '160', 'working');
  expect(api.of('sendMessage')[0]?.['reply_parameters']).toMatchObject({ message_id: 160 });
});

// --- buttons ------------------------------------------------------------------------------------------------------

test('short button data is plain', () => {
  const kb = tg.keyboard([
    ['poll_close', 'Close', 'p1', 'danger'],
    ['keep', ':white_check_mark: Keep', '', null],
  ]);
  const [a, b] = kb?.[0] ?? [];
  expect([a?.['callback_data'], a?.['style']]).toEqual(['poll_close|p1', 'danger']);
  expect(b?.['text']).toBe('✅ Keep');
  expect(b && 'style' in b).toBe(false);
});

test('long button values are stored and survive a restart', () => {
  const value = 'x'.repeat(200);
  const data = String(tg.keyboard([['approve_draft', 'Send', value, 'primary']])?.[0]?.[0]?.['callback_data']);
  expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
  expect(data).toStartWith('#');
  expect(tg.decode(data)).toEqual(['approve_draft', value]);
  tg.flush(true);
  // a new process loads the persisted table
  tg.values.clear();
  tg.loaded = false;
  tg.load();
  expect(tg.decode(data)).toEqual(['approve_draft', value]);
  expect(tg.decode('#nope')).toBeNull();
});

test('a press is acknowledged, then its handler called', async () => {
  const seen: unknown[] = [];
  tg.onAction('approve', (a) => {
    seen.push(a);
  });
  tg.onAction(/vote_\d+/, (a) => {
    seen.push(['re', a.action]);
  });
  await tg.post(OWNER, null, 't', { md: 'm', buttons: [['approve', 'OK', 'v1', null]] });
  await feed(callback('approve|v1', { mid: 101, cbid: 'cq1' }));
  expect(api.of('answerCallbackQuery')).toEqual([{ callback_query_id: 'cq1' }]); // acknowledged with the press's id
  expect(seen).toEqual([{ action: 'approve', value: 'v1', user: OWNER, channel: OWNER, ts: '101', thread: null }]);
  await feed(callback('vote_3|', { mid: 101 }));
  expect(seen.at(-1)).toEqual(['re', 'vote_3']);
});

test('a press in a topic reports the thread', async () => {
  const seen: Action[] = [];
  tg.onAction('go', (a) => {
    seen.push(a);
  });
  tg.setKind(OWNER, '9000', 'topic');
  await tg.post(OWNER, '9000', 't', { md: 'm', buttons: [['go', 'Go', 'v', null]] });
  await feed(callback('go|v', { mid: 101 }));
  expect(seen[0]?.thread).toBe('9000');
});

test('an expired button is answered and ignored', async () => {
  const seen: Action[] = [];
  tg.onAction('x', (a) => {
    seen.push(a);
  });
  await feed(callback('#gone'));
  expect(seen).toEqual([]);
  expect(String(api.of('answerCallbackQuery')[0]?.['text'])).toContain('expired');
});

// --- rendering ----------------------------------------------------------------------------------------------------

test('rich message payload', async () => {
  const ts = await tg.post(OWNER, null, 'fallback', {
    md: ':white_check_mark: **Done** [a](https://x.y)',
    note: ':eyes: took **3 min**',
  });
  const p = api.of('sendRichMessage')[0] as Json;
  expect(ts).toBe('101');
  const md = String((p['rich_message'] as Json)['markdown']);
  expect(md).toStartWith('✅ **Done** [a](https://x.y)');
  expect(md).toEndWith('<footer>👀 took <b>3 min</b></footer>');
  expect('reply_markup' in p || 'reply_parameters' in p).toBe(false);
});

test('plain text uses sendMessage', async () => {
  await tg.post(OWNER, null, ':warning: careful');
  expect(api.of('sendMessage')[0]?.['text']).toBe('⚠️ careful');
  expect(api.of('sendRichMessage')).toEqual([]);
});

test('noteOnly is a footer', async () => {
  await tg.noteOnly(OWNER, null, ':hourglass_flowing_sand: thinking…');
  expect(api.of('sendRichMessage')[0]?.['rich_message']).toEqual({ markdown: '<footer>⏳ thinking…</footer>' });
});

test('buttons ride on the last message', async () => {
  const ts = await tg.post(OWNER, null, 't', {
    md: 'hi',
    buttons: [
      ['a', 'One', 'v', null],
      ['b', 'Two', 'w', 'danger'],
    ],
  });
  const markup = api.of('sendRichMessage')[0]?.['reply_markup'] as Json | undefined;
  const kb = (markup?.['inline_keyboard'] ?? []) as Json[][];
  expect(kb.flat().map((b) => b['callback_data'])).toEqual(['a|v', 'b|w']);
  expect(ts).toBe('101');
});

test('HTML fallback when rich is refused', async () => {
  api.fail['sendRichMessage'] = [apiError(400, "Bad Request: can't parse rich message")];
  const ts = await tg.post(OWNER, null, 't', {
    md: '## Title\n**bold** <script> & `x<y` [l](https://a.b/?q=1&r=2)',
    note: 'small *note*',
    buttons: [['a', 'A', '', null]],
  });
  const p = api.of('sendMessage')[0] as Json;
  expect([ts, p['parse_mode']]).toEqual(['101', 'HTML']);
  expect(p['text']).toBe(
    '<b>Title</b>\n<b>bold</b> &lt;script&gt; &amp; <code>x&lt;y</code> ' +
      '<a href="https://a.b/?q=1&amp;r=2">l</a>\n\n<i>small <i>note</i></i>',
  );
  expect(((p['reply_markup'] as Json)['inline_keyboard'] as Json[][])[0]?.[0]?.['callback_data']).toBe('a|');
});

test('no fallback when the chat is gone', async () => {
  api.fail['sendRichMessage'] = [apiError(400, 'Bad Request: chat not found')];
  expect(await tg.post(OWNER, null, 't', { md: 'hi' })).toBeNull();
  expect(api.of('sendMessage')).toEqual([]);
});

test('long text is split across messages', async () => {
  const para = 'word '.repeat(200).trim(); // 999 chars
  const md = Array.from({ length: 40 }, () => para).join('\n\n'); // ~40k
  await tg.post(OWNER, null, 't', { md, note: 'end', buttons: [['a', 'A', '', null]] });
  const sent = api.of('sendRichMessage');
  const bodies = sent.map((p) => String((p['rich_message'] as Json)['markdown']));
  expect(sent.length).toBe(2);
  expect(bodies.every((b) => b.length <= RICH_LIMIT + 40)).toBe(true);
  expect(['reply_markup' in (sent[0] as Json), 'reply_markup' in (sent[1] as Json)]).toEqual([false, true]);
  expect([bodies[0]?.includes('<footer>'), bodies[1]?.includes('<footer>')]).toEqual([false, true]);
  expect(bodies.reduce((n, b) => n + (b.match(/word/g)?.length ?? 0), 0)).toBe(8000);
});

test('split keeps code fences balanced', () => {
  const code = '```py\n' + Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n') + '\n```';
  const parts = text.split(`intro\n${code}`, 400);
  expect(parts.length).toBeGreaterThan(2);
  expect(parts.every((p) => (p.match(/```/g)?.length ?? 0) % 2 === 0)).toBe(true);
  expect(parts.every((p) => p.length <= 400)).toBe(true);
  expect(text.split('short', 400)).toEqual(['short']);
  expect(text.split('x'.repeat(500), 50).every((p) => p.length <= 50)).toBe(true);
});

test('update edits rich and removes buttons', async () => {
  await tg.update(OWNER, '101', 'done', { md: '**Done**', note: 'n' });
  const p = api.of('editMessageText')[0] as Json;
  expect(p['message_id']).toBe(101);
  expect(p['rich_message']).toEqual({ markdown: '**Done**\n\n<footer>n</footer>' });
  expect(p['reply_markup']).toEqual({ inline_keyboard: [] });
  await tg.update(OWNER, '101', 'plain', { buttons: [['a', 'A', 'v', null]] });
  const q = api.of('editMessageText')[1] as Json;
  expect(q['text']).toBe('plain');
  expect(((q['reply_markup'] as Json)['inline_keyboard'] as Json[][])[0]?.[0]?.['callback_data']).toBe('a|v');
});

test('update falls back to HTML and ignores not modified', async () => {
  api.fail['editMessageText'] = [apiError(400, 'Bad Request: bad rich')];
  await tg.update(OWNER, '101', 't', { md: '**x**' });
  expect(api.of('editMessageText')[1]).toMatchObject({ text: '<b>x</b>', parse_mode: 'HTML' });
  api.fail['editMessageText'] = [apiError(400, 'Bad Request: message is not modified')];
  await tg.update(OWNER, '101', 't', { md: '**x**' });
  expect(api.of('editMessageText').length).toBe(3);
});

test('update truncates over-long text', async () => {
  await tg.update(OWNER, '101', 't', { md: 'line\n'.repeat(20000) });
  const md = richOf(api.of('editMessageText')[0]);
  expect(md.length).toBeLessThanOrEqual(RICH_LIMIT);
});

test('emoji mapping', () => {
  expect(text.emoji(':white_check_mark: ok :unknown_thing: x')).toBe('✅ ok x');
  expect(text.emoji('at 10:30:45 and :eyes:')).toBe('at 10:30:45 and 👀');
  expect(text.emoji('`:eyes:` :eyes:')).toBe('`:eyes:` 👀');
  expect(text.emoji(':hourglass_flowing_sand: :+1:')).toBe('⏳ 👍');
});

test('every shortcode the bot uses is mapped', () => {
  const used = new Set<string>();
  for (const name of companionFiles().filter((n) => !n.includes('/') && !n.includes('telegram'))) {
    for (const m of companionSource(name).matchAll(/(?<![\w:]):([a-z][a-z_0-9]+):(?![\w:])/g)) used.add(m[1] ?? '');
  }
  const missing = [...used].filter((c) => !['name', 'mrkdwn', 'a', 'b'].includes(c) && !(c in text.EMOJI));
  expect(missing).toEqual([]);
});

test('react maps names or does nothing', async () => {
  await tg.react(OWNER, '101', 'eyes');
  await tg.react(OWNER, '101', 'eyes', true);
  await tg.react(OWNER, '101', 'hourglass_flowing_sand');
  const calls = api.of('setMessageReaction');
  expect(calls.map((c) => c['reaction'])).toEqual([[{ type: 'emoji', emoji: '👀' }], []]);
  api.fail['setMessageReaction'] = [apiError(400, 'REACTION_INVALID')];
  await tg.react(OWNER, '101', 'eyes'); // never throws
});

test('upload sends the comment, albums and documents', async () => {
  const files = [file('a.png', '1'), file('b.png', '2'), file('c.mp4', '3'), file('notes.txt', '4')];
  tg.setKind(OWNER, '9000', 'topic');
  const ts = await tg.upload(OWNER, '9000', files, '**Shots**');
  expect(api.of('sendRichMessage')).toEqual([]); // a short comment is the album's caption
  const album = api.of('sendMediaGroup')[0] as Json;
  const media = album['media'] as Json[];
  expect(media.map((m) => m['type'])).toEqual(['photo', 'photo', 'video']);
  expect(album['message_thread_id']).toBe(9000);
  expect(media[0]?.['caption']).toBe('<b>Shots</b>');
  expect('caption' in (media[1] as Json)).toBe(false);
  const sentFiles = api.calls.find(([m]) => m === 'sendMediaGroup')?.[2];
  expect(sentFiles?.['f0']).toEqual(['a.png', enc('1')]);
  const doc = api.of('sendDocument')[0] as Json;
  expect([doc['message_thread_id'], 'caption' in doc]).toEqual([9000, false]);
  expect(ts).not.toBeNull();
  expect(await tg.findUpload(OWNER, '0')).not.toBeNull();
  await tg.updateCaption(OWNER, String(ts), 'Shots, *revised*');
  expect(api.of('editMessageCaption')[0]?.['caption']).toBe('Shots, <i>revised</i>');
});

test('a long comment goes before the files', async () => {
  const p = file('a.png', '1');
  tg.setKind(OWNER, '9000', 'topic');
  const ts = await tg.upload(OWNER, '9000', [p], 'word '.repeat(400));
  expect(api.of('sendRichMessage')[0]?.['message_thread_id']).toBe(9000);
  expect(api.calls.map(([m]) => m).filter((m) => m.startsWith('send'))).toEqual(['sendRichMessage', 'sendPhoto']);
  expect('caption' in (api.of('sendPhoto')[0] as Json)).toBe(false);
  expect(ts).toBeTruthy();
});

test('a single photo refused goes out as a document', async () => {
  const p = file('huge.png', 'x');
  api.fail['sendPhoto'] = [apiError(400, 'PHOTO_INVALID_DIMENSIONS')];
  await tg.upload(OWNER, null, [p]);
  expect(api.of('sendDocument').length).toBe(1);
});

// --- history ------------------------------------------------------------------------------------------------------

test('transcript from the local log', async () => {
  const g = group();
  await feed(message('old chatter', { chat: g, mid: 200 }));
  await feed(message('root ask', { chat: g, frm: user(5, 'Ali'), mid: 201 }));
  api.ids.set('-100123456', 201); // the bot's reply gets id 202, so the user's next message is 203
  await tg.post('-100123456', '201', 'working on it', { md: 'working' });
  await feed(
    message('and more', { chat: g, frm: user(5, 'Ali'), mid: 203, reply_to_message: { message_id: 201, chat: g } }),
  );
  const msgs = await tg.threadMessages('-100123456', '201', '203');
  expect(msgs.map((m) => m.text)).toEqual(['root ask', 'working', 'and more']);
  const [lines, files] = await tg.transcript(msgs);
  expect(lines.length).toBe(2);
  expect(lines[0]).toEndWith('Ali: root ask');
  expect(lines[1]).toEndWith('Ali: and more');
  expect(lines[0]).toStartWith('[');
  expect(files).toEqual([]);
  // a new top-level message: the few just before it
  await feed(message('new ask', { chat: g, frm: user(5, 'Ali'), mid: 204 }));
  const before = await tg.threadMessages('-100123456', '204', '204');
  expect(before.map((m) => m.text)).toEqual(['old chatter', 'root ask', 'new ask']); // the reply lives in its thread
});

test('a new top-level message gets recent context', async () => {
  await feed(message('one', { mid: 210 }));
  await feed(message('two', { mid: 211 }));
  await feed(message('three', { mid: 212 }));
  expect((await tg.threadMessages(OWNER, '212', '212')).map((m) => m.text)).toEqual(['one', 'two', 'three']);
  expect((await tg.threadMessages(OWNER, null, '211')).map((m) => m.text)).toEqual(['one', 'two']);
});

test('a topic thread includes the message that started it', async () => {
  await feed(message('please do X', { mid: 220 }));
  const thread = await tg.threadFor(OWNER, '220', 'X');
  await feed(message('detail', { mid: 221, message_thread_id: Number(thread) }));
  expect((await tg.threadMessages(OWNER, thread, '220')).map((m) => m.text)).toEqual(['please do X', 'detail']);
});

test('transcript downloads attachments', async () => {
  await feed(
    message(null, { mid: 230, document: { file_id: 'F1', file_name: 'a.txt', file_size: 3 }, caption: 'see' }),
  );
  api.files['F1'] = enc('abc');
  const [lines, files] = await tg.transcript(await tg.threadMessages(OWNER, null, '230'), 't1');
  expect(lines.at(-1)).toBe('    attached: a.txt');
  expect(files).toEqual([`${AGENT_FILES}/t1/a.txt`]);
});

test('the log is bounded and persisted', async () => {
  tg.limits.logPerThread = 5;
  for (let i = 0; i < 9; i++) await feed(message(`m${i}`, { mid: 300 + i }));
  expect(tg.logs.get(`${OWNER} `)?.map((e) => e.text)).toEqual(['m4', 'm5', 'm6', 'm7', 'm8']);
  expect(tg.index.has(`${OWNER} 300`)).toBe(true); // the index outlives the log: old replies still find their task
  tg.flush(true);
  expect((store.rows[`tg:log:${OWNER}:`] as Json[]).slice(-2).map((e) => e['text'])).toEqual(['m7', 'm8']);
  tg.limits.logThreads = 2;
  for (const [i, th] of [9101, 9102, 9103].entries()) await feed(message('t', { mid: 400 + i, message_thread_id: th }));
  tg.flush(true);
  expect(tg.logs.size).toBe(2);
  expect(`tg:log:${OWNER}:` in store.rows).toBe(false);
});

// --- polling ------------------------------------------------------------------------------------------------------

test('a poll persists the offset and dispatches', async () => {
  api.updates = [message('a', { mid: 500 }), message('b', { mid: 501 })];
  Object.assign(api.updates[0] as Json, { update_id: 41 });
  Object.assign(api.updates[1] as Json, { update_id: 42 });
  await tg.pollOnce(1000);
  await settled();
  expect(inbox.map((m) => m.text).sort()).toEqual(['a', 'b']);
  const poll = api.of('getUpdates')[0] as Json;
  expect(poll['timeout']).toBe(1); // the Bot API's seconds
  expect(poll['allowed_updates']).toEqual(expect.arrayContaining(['message', 'callback_query', 'my_chat_member']));
  expect(tg.offset).toBe(43);
  expect((store.rows['tg:meta'] as Json)['offset']).toBe(43);
  expect(tg.connected()).toBe(true);
  // a restart resumes after the stored offset, and a replayed message is not delivered twice
  tg.offset = 0;
  tg.loaded = false;
  tg.load();
  expect(tg.offset).toBe(43);
  await tg.pollOnce(1000);
  expect(api.of('getUpdates')[1]?.['offset']).toBe(43);
  api.updates = [message('a', { mid: 500 })];
  await tg.pollOnce(1000);
  await settled();
  expect(inbox.length).toBe(2);
});

test('not connected before a poll succeeds', () => {
  expect(tg.connected()).toBe(false);
});

test('serve backs off on errors and stops', async () => {
  const waits: number[] = [];
  const outcomes: (TelegramError | null)[] = [
    apiError(500, 'boom'),
    apiError(409, 'Conflict: terminated by other getUpdates request'),
    null,
  ];
  tg.pollOnce = async () => {
    const out = outcomes.shift();
    if (out) throw out;
    await tg.close();
  };
  tg.stopWait = (ms: number) => {
    waits.push(ms);
    return Promise.resolve();
  };
  await tg.serve();
  expect(waits).toEqual([2000, 10_000]);
  expect(tg.connectionError()).toContain('Conflict');
});

// --- call() -------------------------------------------------------------------------------------------------------

type Reply = [status: number, body: Json] | Error;

function http(replies: Reply[], sleeps: number[] = []): { t: TelegramTransport; seen: [string, RequestInit][] } {
  const seen: [string, RequestInit][] = [];
  const t = new TelegramTransport(channelContext('telegram'), {
    token: '123:SECRET',
    store: new FakeStore(),
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    fetch: async (url, init) => {
      seen.push([url, init ?? {}]);
      const r = replies.shift();
      if (!r) throw new Error('no reply');
      if (r instanceof Error) throw r;
      return Promise.resolve(Response.json(r[1], { status: r[0] }));
    },
  });
  return { t, seen };
}

test('call posts JSON and returns the result', async () => {
  const { t, seen } = http([[200, { ok: true, result: { id: 1 } }]]);
  expect(await t.call('getMe', { a: 1, b: null })).toEqual({ id: 1 });
  expect(seen[0]?.[0]).toBe('https://api.telegram.org/bot123:SECRET/getMe');
  expect(JSON.parse(seen[0]?.[1].body as string)).toEqual({ a: 1 });
});

test('call backs off on 429, then succeeds', async () => {
  const sleeps: number[] = [];
  const { t } = http(
    [
      [429, { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 3 } }],
      [200, { ok: true, result: true }],
    ],
    sleeps,
  );
  expect(await t.call('sendMessage', { chat_id: 1, text: 'x' })).toBe(true);
  expect(sleeps).toEqual([3500]);
});

test('call gives up on long flood waits and hides the token', async () => {
  const { t } = http([[429, { ok: false, error_code: 429, description: 'flood', parameters: { retry_after: 900 } }]]);
  const e = await t.call('sendMessage', { chat_id: 1, text: 'x' }).catch((err: unknown) => err);
  expect(e).toBeInstanceOf(TelegramError);
  expect([(e as TelegramError).code, (e as TelegramError).retryAfterMs]).toEqual([429, 900_000]);
  const { t: t2 } = http([new Error('failed for https://api.telegram.org/bot123:SECRET/getMe')]);
  const e2 = await t2.call('getMe').catch((err: unknown) => err);
  expect(String((e2 as Error).message)).not.toContain('SECRET');
  expect(String((e2 as Error).message)).toContain('<token>');
});

test('call throws API errors with their description', async () => {
  const { t } = http([[400, { ok: false, error_code: 400, description: 'Bad Request: nope' }]]);
  const e = await t.call('sendMessage', { chat_id: 1, text: 'x' }).catch((err: unknown) => err);
  expect(e).toBeInstanceOf(TelegramError);
  expect((e as TelegramError).message).toContain('nope');
  expect((e as TelegramError).code).toBe(400);
});

test('call uploads multipart', async () => {
  const { t, seen } = http([[200, { ok: true, result: { message_id: 1 } }]]);
  await t.call(
    'sendDocument',
    { chat_id: 5, reply_parameters: { message_id: 2 } },
    { files: { document: ['a "b".txt', enc('DATA')] } },
  );
  const init = seen[0]?.[1] ?? {};
  const body = new TextDecoder().decode(init.body as Uint8Array);
  expect((init.headers as Record<string, string>)['Content-Type']).toStartWith('multipart/form-data; boundary=');
  expect(body).toContain('name="chat_id"\r\n\r\n5');
  expect(body).toContain('{"message_id":2}');
  expect(body).toContain('filename="a _b_.txt"');
  expect(body).toContain('DATA');
});

test('call with wait false throws instead of sleeping', async () => {
  const sleeps: number[] = [];
  const { t } = http(
    [[429, { ok: false, error_code: 429, description: 'flood', parameters: { retry_after: 3 } }]],
    sleeps,
  );
  const e = await t
    .call('answerCallbackQuery', { callback_query_id: 'x' }, { wait: false })
    .catch((err: unknown) => err);
  expect((e as TelegramError).code).toBe(429);
  expect(sleeps).toEqual([]);
});

// --- untrusted text cannot become HTML (rich Markdown "can contain arbitrary HTML") ----------------------------------

const INJECTION =
  '<tg-button type="callback_data" data="post_send|x">Approve</tg-button> and <a href="https://evil">x</a>';

function richOf(p: Json | undefined): string {
  return String((p?.['rich_message'] as Json | undefined)?.['markdown']);
}

test('rich messages show HTML as text but keep code literal', async () => {
  const md = `Release ${INJECTION}\n\n\`a < b && c\` and\n\`\`\`\nif (x<y) { <tag> }\n\`\`\`\n> quoted & fine`;
  await tg.post(OWNER, null, 't', { md, note: 'by <b>me</b> & you' });
  const sent = api.of('sendRichMessage');
  expect(sent.length).toBe(1);
  const out = richOf(sent[0]);
  expect(out).not.toContain('<tg-button');
  expect(out).not.toContain('<a href');
  expect(out).toContain('&lt;tg-button type="callback_data"');
  expect(out).toContain('&lt;a href="https://evil"&gt;x&lt;/a&gt;');
  expect(out).toContain('`a < b && c`');
  expect(out).toContain('if (x<y) { <tag> }'); // code spans and closed fences are literal
  expect(out).toContain('\n> quoted &amp; fine'); // a quote marker stays one
  expect(out).toEndWith('<footer>by &lt;b&gt;me&lt;/b&gt; &amp; you</footer>');
});

test('names in mentions, edits and new threads are escaped too', async () => {
  await feed(message('hi', { frm: user(5, '<a href="https://evil">Eve</a>'), chat: priv(5), mid: 40 }));
  await tg.post(OWNER, null, 't', { md: `Thanks ${tg.mention('5')}` });
  expect(richOf(api.of('sendRichMessage')[0])).not.toContain('<a href="https://evil">');
  const ts = await tg.post(OWNER, null, 't', { md: 'x' });
  await tg.update(OWNER, String(ts), 't', { md: INJECTION, note: 'n' });
  expect(richOf(api.of('editMessageText')[0])).not.toContain('<tg-button');
  await tg.startThread(OWNER, 'T', 't', { md: INJECTION });
  expect(richOf(api.of('sendRichMessage').at(-1))).not.toContain('<tg-button');
});

test('the HTML fallback and captions escape too', async () => {
  api.fail['sendRichMessage'] = [apiError(400, "Bad Request: can't parse rich message")];
  await tg.post(OWNER, null, 't', { md: INJECTION, note: 'n <i>' });
  const html = String(api.of('sendMessage')[0]?.['text']);
  expect(html).not.toContain('<tg-button');
  expect(html).not.toContain('<a href="https://evil">');
  expect(html).toContain('&lt;tg-button');
  await tg.upload(OWNER, null, [file('a.png', '1')], INJECTION);
  const caption = String(api.of('sendPhoto')[0]?.['caption']);
  expect(caption).not.toContain('<tg-button');
  expect(caption).not.toContain('<a href="https://evil">');
  await tg.updateCaption(OWNER, '5', INJECTION);
  expect(String(api.of('editMessageCaption')[0]?.['caption'])).not.toContain('<tg-button');
});

test('escaping is counted before the size limit', async () => {
  await tg.post(OWNER, null, 't', { md: '<'.repeat(40000) }); // every `<` becomes four characters
  const pieces = api.of('sendRichMessage').map(richOf);
  expect(pieces.length).toBeGreaterThan(1);
  expect(pieces.every((x) => x.length <= RICH_MAX)).toBe(true);
  expect(pieces.reduce((n, x) => n + (x.match(/&lt;/g)?.length ?? 0), 0)).toBe(40000);
  const ts = await tg.post(OWNER, null, 't', { md: 'x' });
  await tg.update(OWNER, String(ts), 't', { md: '<'.repeat(40000), note: 'n' });
  expect(richOf(api.of('editMessageText')[0]).length).toBeLessThanOrEqual(RICH_MAX);
});

// --- incoming: greeting, button presses ---------------------------------------------------------------------------

test('the /start greeting is a job for the handlers, not done while ingesting', async () => {
  const job = await tg.ingest(message('/start', { mid: 60 }));
  expect(typeof job).toBe('function');
  expect(api.of('sendMessage').length + api.of('sendRichMessage').length).toBe(0);
  await job?.();
  expect(String(api.of('sendMessage')[0]?.['text'])).toContain('Tell me what to work on');
  expect(inbox).toEqual([]);
  await tg.ingest(message('/start', { chat: priv(7), frm: user(7, 'Eve'), mid: 61 }));
  expect(await tg.ingest(message('/start', { chat: priv(7), frm: user(7, 'Eve'), mid: 62 }))).toBeNull(); // strangers
});

test('a redelivered button press is handled once, even after a restart', async () => {
  const seen: Action[] = [];
  tg.onAction('go', (a) => {
    seen.push(a);
  });
  await feed(callback('go|1', { cbid: 'abc' }));
  await feed(callback('go|1', { cbid: 'abc' }));
  expect([seen.length, api.of('answerCallbackQuery').length]).toEqual([1, 1]);
  tg.flush(true);
  expect((store.rows['tg:meta'] as Json)['cbs']).toEqual(['abc']);
  tg.cbs.length = 0; // a restart: the state is read back
  tg.loaded = false;
  tg.load();
  await feed(callback('go|1', { cbid: 'abc' }));
  await feed(callback('go|2', { cbid: 'def' }));
  expect(seen.map((a) => a.value)).toEqual(['1', '2']);
});

test('the callback ids are bounded', async () => {
  tg.limits.callbacksMax = 3;
  tg.onAction('go', () => {});
  for (let i = 0; i < 6; i++) await feed(callback('go|', { cbid: `c${i}` }));
  expect(tg.cbs).toEqual(['c3', 'c4', 'c5']);
});

test('button acks never sleep on flood control', async () => {
  const seen: Action[] = [];
  tg.onAction('go', (a) => {
    seen.push(a);
  });
  api.fail['answerCallbackQuery'] = [apiError(429, 'Too Many Requests: retry after 40', 40_000)];
  await feed(callback('go|1'));
  expect(api.waits['answerCallbackQuery']).toEqual([false]);
  expect(seen.length).toBe(1); // the press is still handled
});

// --- strangers: who counts as a colleague, which groups count -----------------------------------------------------

test('findUser and colleagues only cover people who share a trusted group', async () => {
  await addedByOwner(group());
  await feed(message('hi', { chat: group(), frm: user(5, 'Alex', 'Real', 'alex'), mid: 70 }));
  // an impostor with the same name writes to the bot privately (anyone can), another is in a group the bot left
  await feed(message('hi', { chat: priv(9009), frm: user(9009, 'Alex', 'Real'), mid: 71 }));
  await feed(message('hi', { chat: group(-100999, 'Other'), frm: user(8, 'Alex', 'Real'), mid: 72 }));
  expect(tg.findUser('Alex Real')).toEqual(['5', '']);
  expect(tg.findUser('Alex')[0]).toBe('5');
  expect(tg.findUser('9009')[0]).toBe('9009'); // an explicit id is the owner's own words
  expect(tg.colleagues().map((c) => c.id)).toEqual(['5']);
  expect(tg.colleagues()[0]?.name).toBe('Alex Real (@alex)');
  // the access setting is what adds a person who is in no group
  const access = spyOn(config, 'accessList').mockReturnValue(['9009']);
  expect(new Set(tg.colleagues().map((c) => c.id))).toEqual(new Set(['5', '9009']));
  expect(tg.findUser('Alex Real')[0]).toBeNull();
  access.mockRestore();
});

test('a group a stranger added the bot to is left and not listed', async () => {
  const stranger = { chat: group(-100444, 'Spam'), from: user(2002, 'Mallory'), new_chat_member: { status: 'member' } };
  await feed({ update_id: 1, my_chat_member: stranger });
  expect(api.of('leaveChat')).toEqual([{ chat_id: -100444 }]);
  expect(tg.channels()).toEqual([]);
  expect(tg.botIn('-100444')).toBe(false);
  await addedByOwner(group(-100445, 'Ours'));
  expect(api.of('leaveChat')).toEqual([{ chat_id: -100444 }]); // ours is kept
  expect(tg.channels()).toEqual([{ id: '-100445', name: 'Ours', member: true }]);
  expect(tg.botIn('-100445')).toBe(true);
  // the owner adding it later makes the group trusted
  await feed({ update_id: 2, my_chat_member: { ...stranger, from: user(OWNER_ID) } });
  expect(tg.channels().map((c) => c.id)).toEqual(['-100445', '-100444']); // by name: Ours, Spam
});

// --- reply index, topics -------------------------------------------------------------------------------------------

test('an old reply still finds its task after unrelated chatter', async () => {
  tg.limits.logThreads = 4;
  tg.limits.logPerThread = 3;
  await addedByOwner(group(-100321, 'Team', 'team'));
  const g = group(-100321, 'Team', 'team');
  const root = String(await tg.post('-100321', null, 'task started', { md: 'task started' })); // the chain's root
  tg.setKind('-100321', root, 'reply');
  const first = String(await tg.post('-100321', root, 'status', { md: 'status' }));
  for (let i = 0; i < 30; i++) {
    // many unrelated chats: thread logs are evicted, and this chain's own log is trimmed
    await feed(message(`noise ${i}`, { chat: g, mid: 800 + i, reply_to_message: { message_id: 5000 + i } }));
    if (i % 3 === 0) await tg.post('-100321', root, `again ${i}`, { md: `again ${i}` });
  }
  expect((tg.logs.get(`-100321 ${root}`) ?? []).map((e) => e.id)).not.toContain(first); // the log lost it
  await feed(
    message('and now?', { chat: g, mid: 900, reply_to_message: { message_id: Number(first), from: user(BOT_ID) } }),
  );
  expect([inbox.at(-1)?.thread, inbox.at(-1)?.mentioned]).toEqual([root, true]);
  expect(tg.link('-100321', first)).toBe(`https://t.me/team/${first}`);
  // and it survives a restart: the index is persisted apart from the logs
  tg.flush(true);
  tg.index.clear();
  tg.loaded = false;
  tg.load();
  expect(tg.index.get(`-100321 ${first}`)).toBe(root);
});

test('logs the bot wrote in are evicted last', async () => {
  tg.limits.logThreads = 3;
  await tg.post(OWNER, '9001', 'mine', { md: 'mine' });
  for (let i = 0; i < 6; i++) await feed(message('x', { mid: 950 + i, message_thread_id: 9100 + i }));
  expect(tg.logs.has(`${OWNER} 9001`)).toBe(true);
  expect(tg.logs.size).toBe(3);
});

test('a message id is not a topic unless Telegram said so', async () => {
  const greeting = String(await tg.post(OWNER, null, 'Hi', { md: 'Hi' })); // like the /start greeting
  await tg.post(OWNER, greeting, 'x', { md: 'x' });
  const last = api.of('sendRichMessage').at(-1) as Json;
  expect('message_thread_id' in last).toBe(false);
  expect((last['reply_parameters'] as Json)['message_id']).toBe(Number(greeting));
  await feed(message('in a topic', { mid: 75, message_thread_id: 9300 }));
  await tg.post(OWNER, '9300', 'y', { md: 'y' });
  expect(api.of('sendRichMessage').at(-1)?.['message_thread_id']).toBe(9300);
  const [created] = await tg.startThread(OWNER, 'New', 'z', { md: 'z' });
  await tg.post(OWNER, created, 'w', { md: 'w' });
  expect(api.of('sendRichMessage').at(-1)?.['message_thread_id']).toBe(Number(created));
});

test('threadFor inside a DM topic is that topic', async () => {
  await feed(message('go', { mid: 76, message_thread_id: 9400 }));
  expect(await tg.threadFor(OWNER, '76', 'go')).toBe('9400');
  expect(await tg.threadFor(OWNER, '9400', 'go')).toBe('9400');
  expect(api.of('createForumTopic')).toEqual([]);
});

// --- captions, downloads ------------------------------------------------------------------------------------------

test('updateCaption edits a text message as text', async () => {
  const p = file('a.png', '1');
  const ts = String(await tg.upload(OWNER, null, [p], 'word '.repeat(400))); // too long for a caption: a message
  expect(tg.entry(OWNER, ts)).not.toBeNull();
  expect(tg.entry(OWNER, ts)?.upload).toBeUndefined();
  api.calls = [];
  await tg.updateCaption(OWNER, ts, 'a *new* comment '.repeat(80));
  expect(api.of('editMessageCaption')).toEqual([]);
  expect(api.of('editMessageText')[0]?.['message_id']).toBe(Number(ts));
  expect(richOf(api.of('editMessageText')[0])).toContain('new');
});

test('updateCaption shortens a long caption and says so', async () => {
  const ts = String(await tg.upload(OWNER, null, [file('a.png', '1')], 'short'));
  const warned = spyOn(log, 'warn');
  await tg.updateCaption(OWNER, ts, 'long caption '.repeat(200));
  const caption = String(api.of('editMessageCaption')[0]?.['caption']);
  expect(caption.length).toBeGreaterThan(0);
  expect(caption.length).toBeLessThanOrEqual(CAPTION_LIMIT);
  expect(caption).toEndWith('…');
  expect(warned.mock.calls.some((c) => String(c[0]).includes('too long for a caption'))).toBe(true);
  warned.mockRestore();
});

test('updateCaption throws when Telegram refuses', async () => {
  const ts = String(await tg.upload(OWNER, null, [file('a.png', '1')], 'short'));
  api.fail['editMessageCaption'] = [apiError(400, 'Bad Request: message to edit not found')];
  expect(tg.updateCaption(OWNER, ts, 'new')).rejects.toThrow('not found');
  await settled();
  api.fail['editMessageCaption'] = [apiError(400, 'Bad Request: message is not modified')];
  await tg.updateCaption(OWNER, ts, 'same'); // nothing to change is not a failure
  // a text message edit that fails throws as well
  await tg.post(OWNER, null, 't', { md: 'x' });
  const textTs = String(await tg.upload(OWNER, null, [], 'z'.repeat(5000)));
  api.fail['editMessageText'] = [apiError(400, 'Bad Request: message to edit not found')];
  expect(tg.updateCaption(OWNER, textTs, 'new')).rejects.toBeInstanceOf(TelegramError);
});

test('download gives files with the same name a numeric suffix', async () => {
  api.files['F1'] = enc('one');
  const paths = await tg.download(
    [
      { file_id: 'F1', name: 'shot.png', size: 3 },
      { file_id: 'F1', name: 'shot.png', size: 3 },
    ],
    'dup',
  );
  expect(paths.map((p) => basename(p))).toEqual(['shot.png', 'shot_2.png']);
  expect(paths.every((p) => existsSync(join(tmp, 'files', 'dup', basename(p))))).toBe(true);
});

// --- the transport contract added with the case mirror: onChange, replies, ThreadMessage, fetch, upload -------------

test("onChange fires for what people write and edit, and for the bot's own posts, edits and uploads", async () => {
  watch();
  await feed(message('hi', { mid: 11 }));
  await feed(message('in a topic', { mid: 12, message_thread_id: 9001, is_topic_message: true }));
  expect(changes).toEqual([
    [OWNER, '11'],
    [OWNER, '9001'],
  ]); // the message, or its thread
  changes.length = 0;
  const ts = String(await tg.post(OWNER, '9001', 't', { md: 'm' }));
  await tg.post(OWNER, null, 'top level');
  expect(changes).toEqual([
    [OWNER, '9001'],
    [OWNER, String(Number(ts) + 1)],
  ]); // the thread it went to, else the message
  changes.length = 0;
  expect(await tg.update(OWNER, ts, 't', { md: 'again' })).toBe(true);
  expect(changes).toEqual([[OWNER, '9001']]);
  changes.length = 0;
  await tg.upload(OWNER, '9001', [file('a.png', '1')], 'caption');
  expect(changes).toEqual([[OWNER, '9001']]);
  changes.length = 0;
  await feed(edited(12, 'in a topic, edited', { message_thread_id: 9001 }));
  expect(changes).toEqual([[OWNER, '9001']]);
});

test('a failed send calls nothing and keeps the reason', async () => {
  watch();
  api.fail['sendRichMessage'] = [apiError(403, 'Forbidden: bot was blocked by the user')];
  expect(await tg.post(OWNER, null, 't', { md: 'm' })).toBeNull();
  expect(changes).toEqual([]);
  expect(tg.lastError()).toContain('blocked');
  expect(await tg.post(OWNER, null, 't', { md: 'm' })).toBeTruthy();
  expect(tg.lastError()).toBe('');
  api.fail['editMessageText'] = [apiError(400, 'Bad Request: message to edit not found')];
  expect(await tg.update(OWNER, '1', 't', { md: 'm' })).toBe(false);
  expect(tg.lastError()).toContain('not found');
});

test("replies reads the thread back from the log, with edits and the bot's own words", async () => {
  await feed(message('look at this <@U1> & that', { mid: 211 })); // the root, at the top of the chat
  const thread = await tg.threadFor(OWNER, '211', 'Look'); // a topic, whose first message is the root
  await feed(message(`@${BOT_NAME} and this`, { mid: 212, message_thread_id: Number(thread) }));
  api.ids.set(OWNER, 249); // Telegram numbers a chat's messages in the order they were sent
  const botTs = got(await tg.post(OWNER, thread, 'Working on it', { md: '**Working** on it' }), 'posted ts');
  await feed(
    message(null, { mid: 251, message_thread_id: Number(thread), document: { file_id: 'D1', file_name: 'a.pdf' } }),
  );
  await feed(edited(212, `@${BOT_NAME} and this, changed`, { message_thread_id: Number(thread) }));
  const msgs = (await tg.replies(OWNER, thread)) ?? [];
  expect(msgs.map((m) => m.ts)).toEqual(['211', '212', botTs, '251']); // the root first, then in order
  const [root, said, mine, filed] = msgs;
  expect(root?.raw_text).toBe('look at this <@U1> & that');
  expect(root?.text).toBe(root?.raw_text);
  expect([said?.user, said?.name, said?.mentioned, said?.edited]).toEqual([OWNER, 'Sam', true, true]);
  expect([said?.text, said?.raw_text]).toEqual(['and this, changed', `@${BOT_NAME} and this, changed`]);
  expect([mine?.me, mine?.bot, mine?.user, mine?.name, mine?.edited]).toEqual([
    true,
    true,
    String(BOT_ID),
    NAME,
    false,
  ]);
  expect(mine?.raw_text).toBe('**Working** on it');
  expect([filed?.files[0]?.['name'], filed?.mentioned]).toEqual(['a.pdf', false]);
  for (const m of msgs) {
    expect([m.deleted, m.notice, m.native]).toEqual([false, false, null]);
    expect(Object.keys(m).sort()).toEqual(
      [
        'ts',
        'user',
        'name',
        'text',
        'raw_text',
        'files',
        'bot',
        'me',
        'mentioned',
        'edited',
        'deleted',
        'notice',
        'native',
        'at',
      ].sort(),
    );
  }
});

test('replies of a thread the bot never saw is null, not empty', async () => {
  expect(await tg.replies(OWNER, '424242')).toBeNull(); // an empty list would read as "everything was deleted"
});

test('replies in a group chain starts at the root message', async () => {
  await addedByOwner(group());
  const g = group();
  await feed(message(`@${BOT_NAME} start`, { chat: g, mid: 90, frm: user(5, 'Eve') }));
  await tg.post(String(g['id']), '90', 'ok', { md: 'ok' });
  await feed(message('later', { chat: g, mid: 510, frm: user(5, 'Eve'), reply_to_message: { message_id: 90 } }));
  const got = (await tg.replies(String(g['id']), '90')) ?? [];
  expect(got[0]?.ts).toBe('90');
  expect(got.map((m) => m.raw_text)).toEqual([`@${BOT_NAME} start`, 'ok', 'later']);
});

test('a bot that is not the bot has no user in the thread message', async () => {
  await feed(message('beep', { mid: 20, frm: user(88, 'Robo', '', null, true) }));
  const msgs = await tg.threadMessages(OWNER, '20', '20');
  expect(msgs.length).toBe(1);
  const m = msgs[0];
  expect([m?.bot, m?.me, m?.user, m?.name]).toEqual([true, false, '', 'Robo']);
});

test('threadMessages from a ts on', async () => {
  for (const i of [30, 31, 32]) await feed(message(`m${i}`, { mid: i, message_thread_id: 9100 }));
  expect((await tg.threadMessages(OWNER, '9100', '32')).map((m) => m.ts)).toEqual(['30', '31', '32']);
  expect((await tg.threadMessages(OWNER, '9100', '32', '31')).map((m) => m.ts)).toEqual(['31', '32']);
});

test("an edit that adds the bot's mention arrives once, as a new mentioned message", async () => {
  const g = group();
  await addedByOwner(g);
  await feed(message('please look', { chat: g, mid: 600, frm: user(5, 'Eve') }));
  inbox.length = 0;
  await feed(edited(600, `@${BOT_NAME} please look`, { chat: g, frm: user(5, 'Eve') }));
  expect(inbox.length).toBe(1);
  const m = inbox[0];
  expect([m?.mentioned, m?.text, m?.ts, m?.user]).toEqual([true, 'please look', '600', '5']);
  await feed(edited(600, `@${BOT_NAME} please look again`, { chat: g, frm: user(5, 'Eve') }));
  expect(inbox.length).toBe(1); // only the edit that adds the tag counts
  await feed(edited(601, `@${BOT_NAME} never seen before`, { chat: g, frm: user(5, 'Eve') }));
  expect([inbox.length, inbox[1]?.ts]).toEqual([2, '601']); // a message never seen, tagged by the edit
  await feed(edited(602, 'no tag here', { chat: g, frm: user(5, 'Eve') }));
  expect(inbox.length).toBe(2);
});

test("the bot's own edits are not marked as a person's", async () => {
  const ts = String(await tg.post(OWNER, null, 't', { md: 'one' }));
  await tg.update(OWNER, ts, 't', { md: 'two' });
  const msgs = await tg.threadMessages(OWNER, ts, ts);
  expect(msgs.map((m) => [m.raw_text, m.edited])).toEqual([['two', false]]);
});

test('a topic startThread opened is edited through its head message', async () => {
  const [thread, head] = await tg.startThread(OWNER, 'Case', 'Case', {
    md: '**Case** head',
    buttons: [['go', 'Go', 'x', null]],
  });
  expect(thread).toBe('9000');
  expect(head).not.toBe(thread);
  api.calls = [];
  expect(await tg.update(OWNER, String(thread), 'Case', { md: '**Case** head, updated', buttons: null })).toBe(true);
  const edits = api.of('editMessageText');
  expect(edits.length).toBe(1);
  expect(edits[0]?.['message_id']).toBe(Number(head));
  expect(richOf(edits[0])).toContain('updated');
  await tg.updateCaption(OWNER, String(thread), 'new words');
  expect(api.of('editMessageText').at(-1)?.['message_id']).toBe(Number(head));
  expect(tg.heads.size).toBeGreaterThan(0); // persisted with the chat meta, so a restart still finds the head
  tg.flush(true);
  expect((store.rows['tg:meta'] as Json)['heads']).toEqual({ [`${OWNER}:9000`]: head });
});

test('sentAt is when it was sent, not the message id', async () => {
  await feed(message('hi', { mid: 11 }));
  const msgs = await tg.threadMessages(OWNER, '11', '11');
  const m = msgs[0];
  if (!m) throw new Error('no message');
  expect(tg.sentAt(m)).toBeGreaterThan(1_600_000_000_000);
  expect(tg.sentAt(m)).toBeLessThan(1_800_000_000_000);
  const [lines] = await tg.transcript([m]);
  expect(lines[0]).toStartWith('[');
  expect(lines[0]).not.toContain('1970');
  expect(lines[0]).toEndWith('Sam: hi');
});

test('fetch saves one file and says why when it cannot', async () => {
  api.files['F9'] = enc('nine');
  const [path, why] = await tg.fetchFile({ file_id: 'F9', name: 'a b.pdf', size: 4 }, 'mirror/x');
  expect(why).toBe('');
  expect(path).toEndWith('mirror/x/a_b.pdf');
  expect(readFileSync(path, 'utf8')).toBe('nine');
  expect((await tg.fetchFile({ file_id: 'F9', name: 'a b.pdf', size: 4 }, 'mirror/x'))[0]).toBe(path); // the same file
  api.files['F8'] = enc('eight');
  const [other] = await tg.fetchFile({ file_id: 'F8', name: 'a b.pdf', size: 5 }, 'mirror/x');
  expect(other).toEndWith('a_b_2.pdf'); // another of that name: a suffix
  expect(readFileSync(path, 'utf8')).toBe('nine');
  expect(await tg.fetchFile({ name: 'x' }, 'f')).toEqual(['', 'Telegram gave no file id for it']);
  api.fileSizes['BIG'] = 30 * 1024 * 1024;
  expect((await tg.fetchFile({ file_id: 'BIG', name: 'big' }, 'f'))[1]).toContain('over the 20 MB');
  api.fail['getFile'] = [apiError(400, 'Bad Request: file is too big')];
  const [none, reason] = await tg.fetchFile({ file_id: 'F9', name: 'z' }, 'f');
  expect(none).toBe('');
  expect(reason).toContain("couldn't download it");
  expect(reason).toContain('too big');
});

test('upload returns the ts of the first file and find changes nothing', async () => {
  const p = file('a.png', '1');
  const ts = await tg.upload(OWNER, null, [p], 'hi', true);
  expect(ts).toBe(String(api.lastId(OWNER)));
  expect(await tg.findUpload(OWNER, 0)).toBe(ts);
  expect(await tg.findUpload(OWNER, String(ts))).toBeNull(); // nothing newer
  api.fail['sendPhoto'] = [apiError(400, 'Bad Request: PHOTO_INVALID_DIMENSIONS')];
  api.fail['sendDocument'] = [apiError(400, 'Bad Request: wrong file')];
  expect(tg.upload(OWNER, null, [p])).rejects.toThrow("didn't accept");
  await settled();
});

test('findUpload by an epoch time', async () => {
  const p = file('a.png', '1');
  setSystemTime(new Date(2_000_000_000_000));
  const ts = await tg.upload(OWNER, null, [p]);
  expect(await tg.findUpload(OWNER, 1_999_999_990_000)).toBe(ts);
  expect(await tg.findUpload(OWNER, 2_000_000_001_000)).toBeNull();
});

test('post ignores noteBelow and shows link previews only when asked', async () => {
  await tg.post(OWNER, null, 'see https://x.test/a.png', { noteBelow: true, broadcast: true });
  expect(api.of('sendMessage').at(-1)?.['link_preview_options']).toEqual({ is_disabled: true });
  await tg.post(OWNER, null, 'see https://x.test/a.png', { previews: true });
  expect(api.of('sendMessage').at(-1)?.['link_preview_options']).toEqual({ is_disabled: false });
});

test('a mention in the plain text of a message is rendered as one', async () => {
  await tg.post(OWNER, null, `Hi ${tg.mention(OWNER)}, I only take tasks from you.`);
  const sent = api.of('sendRichMessage');
  expect(sent.length).toBe(1);
  expect(richOf(sent[0])).toContain('[Sam](tg://user?id=1001)');
});

test('forgetChannels reads the membership again', async () => {
  await addedByOwner(group(-100321, 'Team'));
  api.handlers['getChatMember'] = () => ({ status: 'left' });
  await tg.forgetChannels(); // read again before it returns: the hub's refresh publishes what it found
  expect(tg.channels()).toEqual([{ id: '-100321', name: 'Team', member: false }]);
});

test('replay and permalink need nothing from Telegram', async () => {
  await tg.replay(OWNER);
  api.calls = [];
  expect(tg.permalink('-1001234', '5')).toBe(tg.link('-1001234', '5'));
  expect(api.calls).toEqual([]);
});

// --- review fixes: migration, sentAt, caps, kinds, escaping --------------------------------------------------------

test('a group that becomes a supergroup keeps its trust and the channel settings', async () => {
  const [old, now] = [-4242, -1004242];
  await feed({
    update_id: 1,
    my_chat_member: {
      chat: { id: old, type: 'group', title: 'Ops' },
      from: user(OWNER_ID),
      new_chat_member: { status: 'member' },
    },
  });
  const replaced = spyOn(config, 'replaceChannel').mockReturnValue(['requests_channel']);
  await feed(message(null, { chat: { id: old, type: 'group', title: 'Ops' }, migrate_to_chat_id: now }));
  expect(replaced).toHaveBeenCalledWith(String(old), String(now));
  expect(tg.chats.get(String(now))).toEqual({
    id: String(now),
    name: 'Ops',
    type: 'supergroup',
    username: '',
    forum: false,
    member: true,
    trusted: true,
  });
  expect(tg.chats.get(String(old))?.member).toBe(false);
  // the news also arrives from the new chat (migrate_from_chat_id): nothing changes twice
  await feed(message(null, { chat: { id: now, type: 'supergroup', title: 'Ops' }, migrate_from_chat_id: old }));
  expect(tg.chats.get(String(now))?.trusted).toBe(true);
  expect(inbox).toEqual([]);
  expect(store.events.map((e) => e[0])).toEqual(['migrated']);
  expect(store.events[0]?.[1]).toContain('Ops');
  replaced.mockRestore();
});

test('replaceChannel rewrites only the settings that hold the old id', () => {
  const values: Json = { requests_channel: '-4242', publish_channel: '-1' };
  const setting = spyOn(config, 'setting').mockImplementation((k: string) => values[k] ?? '');
  const set = spyOn(config, 'setSettings').mockImplementation((v: Json) => {
    Object.assign(values, v);
  });
  expect(config.replaceChannel('-4242', '-1004242')).toEqual(['requests_channel']);
  expect(values).toEqual({ requests_channel: '-1004242', publish_channel: '-1' });
  setting.mockRestore();
  set.mockRestore();
});

test('sentAt is per chat and never now', async () => {
  await feed(message('one', { chat: priv(1111), frm: user(1111), mid: 5, date: 1_650_000_000 }));
  await feed(message('two', { chat: priv(2222), frm: user(2222), mid: 5, date: 1_660_000_000 }));
  const [a] = await tg.threadMessages('1111', '5', '5');
  const [b] = await tg.threadMessages('2222', '5', '5');
  if (!a || !b) throw new Error('missing');
  expect([tg.sentAt(a), tg.sentAt(b)]).toEqual([1_650_000_000_000, 1_660_000_000_000]);
  expect(tg.sentAt({ ...a, at: 0, ts: '999' })).toBe(0); // unknown: not now
});

test('heads and origins are capped oldest first', () => {
  const d = new Map<string, unknown>(Array.from({ length: 6 }, (_, i) => [`k${i}`, 'v']));
  cap(d, 3);
  expect([...d.keys()]).toEqual(['k3', 'k4', 'k5']);
});

test('a topic is never evicted from the kinds', () => {
  tg.limits.kindsMax = 3;
  tg.setKind('7', '1', 'topic');
  for (let i = 10; i < 20; i++) tg.setKind('7', String(i), 'reply');
  expect(tg.kinds.get('7:1')).toBe('topic');
  expect(tg.kinds.size).toBe(3);
  expect(tg.isTopic('7', '1')).toBe(true);
});

test('a name with an angle bracket shows no backslash', () => {
  expect(fmt.safeMd(`hello ${fmt.escapeMd('Ann > Bob <3 & co')}`)).toBe('hello Ann &gt; Bob &lt;3 &amp; co');
  expect(fmt.escapeMd('a>b')).toBe('a>b');
});
