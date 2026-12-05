// Scenarios 1-4, 9, 10: tasks in topics and reply chains, groups, files, status lines, Slack-only features off.
import {
  COMPANION_DIR,
  GROUP,
  ROUTE,
  OWNER,
  ROOT,
  agent,
  agentSends,
  api,
  body,
  everything,
  feed,
  fresh,
  joinGroup,
  say,
  sent,
  setSettings,
  snapshot,
  tg,
  topicOf,
} from './harness.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stamp } from '@agentlab/t3db';
import * as chat from '../../src/chat/index.ts';
import * as config from '../../src/config.ts';
import * as machine from '../../src/machine.ts';
import * as outbox from '../../src/outbox.ts';
import * as projects from '../../src/projects.ts';
import * as publish from '../../src/publish.ts';
import * as requests from '../../src/requests.ts';
import type { Task } from '../../src/shapes.ts';
import { state } from '../../src/state.ts';
import * as t3 from '../../src/t3.ts';
import * as tasks from '../../src/tasks.ts';
import { apiError, group, message, priv, user } from '../fakes/telegram.ts';

beforeEach(fresh);
afterEach(() => {
  mock.restore();
});

const STRANGER = user(2002, 'Mallory');
const FRIEND = user(3003, 'Salah');
const BOT = '@companion_bot';

function onlyTask(): [string, Task] {
  const all = Object.entries(state.tasks);
  expect(all).toHaveLength(1);
  return all[0];
}

function snap(status: string | null, answer: string | null = null, extra: Partial<t3.Snapshot> = {}): void {
  spyOn(t3, 'snapshot').mockImplementation(snapshot(status, answer, extra));
}

// --- 1. the owner writes in the private chat root -> a topic per task ---------------------------------------------

test('a message in the private chat opens a topic and starts the task', async () => {
  const t3log = agent();
  await say('please summarise the open invoices');
  const topics = api.of('createForumTopic');
  expect(topics).toHaveLength(1);
  expect(topics[0]?.['chat_id']).toBe(Number(OWNER));
  expect(String(topics[0]?.['name'])).toContain('summarise the open invoices');
  expect(t3log.started).toHaveLength(1);
  const prompt = t3log.started[0]?.[2] ?? '';
  expect(prompt).toContain('please summarise the open invoices');
  expect(prompt).toContain('a DM with you');
  const tid = topicOf(api);
  const [k, task] = onlyTask();
  expect(k).toBe(`${OWNER}:${tid}`);
  expect(task.thread_ts).toBe(tid);
  expect(task.channel).toBe(OWNER);
  // "thinking" is Telegram's own draft placeholder inside the topic (no message), and the trigger got an eyes reaction
  expect(sent(api).filter(([m]) => m === 'sendRichMessage')).toEqual([]);
  const drafts = api.of('sendMessageDraft');
  expect(drafts).toHaveLength(1);
  expect(drafts[0]).toMatchObject({ chat_id: Number(OWNER), message_thread_id: Number(tid), text: '' });
  expect(drafts[0]?.['draft_id']).toBeTruthy();
  expect(tg.isLive(task.line?.ts)).toBe(true);
  expect(api.of('setMessageReaction')[0]?.['reaction']).toEqual([{ type: 'emoji', emoji: '👀' }]);
});

test('each new private message is its own ask, not merged with earlier ones', async () => {
  const t3log = agent();
  await say('make the daily video');
  await say('are you running on pi?');
  await say('clean up my email');
  expect(t3log.started).toHaveLength(3);
  const ask = (t3log.started[2]?.[2] ?? '').split('\n\n---\n')[0];
  expect(ask).toBe('clean up my email');
  expect(String(api.of('createForumTopic')[2]?.['name'])).toContain('clean up my email');
});

test("a new private message gets none of the earlier tasks' words or files", async () => {
  const t3log = agent();
  const given: string[][] = [];
  const real = chat.transcript.bind(chat);
  spyOn(chat, 'transcript').mockImplementation((msgs, folder) => {
    given.push(msgs.map((m) => m.raw_text));
    return real(msgs, folder);
  });
  await say('fix the alrisali app icon');
  await say('make the daily video');
  expect(t3log.started).toHaveLength(2);
  const second = t3log.started[1]?.[2] ?? '';
  expect(second.split('Your recent work with')[0]).not.toContain('alrisali');
  expect(second).not.toContain('For context');
  expect(given[1]).toEqual(['make the daily video']);
});

test('a new private message is routed by itself, not by earlier asks', async () => {
  agent();
  const seen: string[][] = [];
  spyOn(projects, 'route').mockImplementation((...args) => {
    seen.push(args.map(String));
    return { ...ROUTE };
  });
  await say('fix the alrisali app icon');
  await say('is there a tool on GitHub to find trending hashtags on TikTok?');
  expect(seen).toHaveLength(2);
  const [, ask, context] = seen[1] ?? [];
  expect(ask).toContain('trending hashtags');
  expect(ask).not.toContain('alrisali');
  expect(context).not.toContain('alrisali');
});

test('progress shows as a draft and the answer is posted into the topic', async () => {
  agent();
  await say('check the queue');
  const tid = Number(topicOf(api));
  const [, task] = onlyTask();
  api.calls.length = 0;
  // still running: the step shows in the draft, nothing is edited
  snap('', null, {
    running: true,
    workers: [['w1', 'Scan logs', true]],
    messages: [['m0', stamp(), 'Reading the queue state.']],
  });
  task.last_status_at = 0; // the line may be updated now (Python set STATUS_EVERY to 0)
  await tasks.tick(task);
  expect(api.of('editMessageText')).toEqual([]);
  const drafts = api.of('sendMessageDraft');
  expect(drafts.at(-1)?.['message_thread_id']).toBe(tid);
  expect(String(drafts.at(-1)?.['text'])).toContain('1 worker running');
  // finished: the answer is a new rich message in the topic, the status stops, 👀 becomes 👍
  api.calls.length = 0;
  task.quiet_since = 1;
  task.workers_said = 0;
  snap('completed', 'The queue is empty. **Nothing** to do.');
  await tasks.tick(task);
  const answers = sent(api)
    .filter(([m]) => m === 'sendRichMessage')
    .map(([, p]) => p);
  expect(answers.at(-1)?.['message_thread_id']).toBe(tid);
  expect(body(answers.at(-1) ?? {})).toContain('The queue is empty. **Nothing** to do.');
  expect(tg.live.size).toBe(0);
  expect(task.line).toBeNull();
  expect(api.of('setMessageReaction').at(-1)?.['reaction']).toEqual([{ type: 'emoji', emoji: '👍' }]);
  expect(machine.outcome(task)).toBe('answered');
  expect(machine.running(task)).toBe(false);
});

test('in a group the thinking line is the typing status, and a failed turn keeps no 👍', async () => {
  agent();
  await joinGroup(GROUP);
  await say(`${BOT} check the queue`, { chat: GROUP });
  const [, task] = onlyTask();
  expect(api.of('sendMessageDraft')).toEqual([]);
  expect(api.of('sendChatAction')).toEqual([{ chat_id: GROUP['id'], action: 'typing' }]);
  expect(tg.isLive(task.line?.ts)).toBe(true);
  api.calls.length = 0;
  task.quiet_since = 1;
  snap('failed', 'It broke.');
  await tasks.tick(task);
  expect(api.of('setMessageReaction').at(-1)?.['reaction']).toEqual([]); // the 👀 is taken off, not made a 👍
  expect(tg.live.size).toBe(0);
});

test('a status is shown again while its task still shows it, and dropped once it does not', async () => {
  agent();
  await say('check the queue');
  const [, task] = onlyTask();
  tg.watchLines((ts) => (ts === task.line?.ts ? { thread: task.thread_ts } : null));
  api.calls.length = 0;
  await tg.liveTick(Date.now() / 1000 + 5); // a draft lasts 30 s: not due yet
  expect(api.of('sendMessageDraft')).toEqual([]);
  await tg.liveTick(Date.now() / 1000 + 25);
  expect(api.of('sendMessageDraft')).toHaveLength(1);
  task.line = null; // the task let it go without closing it
  expect(tg['liveLoop']).not.toBeNull();
  await tg.liveTick(Date.now() / 1000 + 60);
  expect(tg.live.size).toBe(0);
  expect(tg['liveLoop']).toBeNull(); // nothing live: the keep-alive loop stops
});

test('the keep-alive loop runs only while a status is live, and close() stops it', async () => {
  agent();
  expect(tg['liveLoop']).toBeNull();
  await say('check the queue');
  expect(tg['liveLoop']).not.toBeNull();
  await tg.close();
  expect(tg['liveLoop']).toBeNull();
});

test('a status line after a restart starts again in its own topic', async () => {
  agent();
  await say('check the queue');
  const tid = Number(topicOf(api));
  const [, task] = onlyTask();
  const ts = task.line?.ts ?? '';
  tg.live.clear(); // the restart forgot it
  tg.watchLines((t) => (t === ts ? { thread: task.thread_ts } : null));
  api.calls.length = 0;
  await tg.update(OWNER, ts, 'thinking…', { note: ':seedling: Reading the logs' });
  expect(api.of('sendMessageDraft')).toMatchObject([{ message_thread_id: tid, text: 'Reading the logs' }]);
});

test('a follow-up inside the topic continues the same task', async () => {
  const t3log = agent();
  await say('check the queue');
  const tid = Number(topicOf(api));
  api.calls.length = 0;
  await feed(message('and the dead letters too', { chat: priv(), message_thread_id: tid }));
  expect(api.of('createForumTopic')).toEqual([]);
  expect(t3log.started).toHaveLength(1);
  expect(t3log.sent).toHaveLength(1);
  expect(t3log.sent[0]?.[0]).toBe('T_1');
  expect(t3log.sent[0]?.[1]).toContain('and the dead letters too');
  expect(Object.keys(state.tasks)).toHaveLength(1);
});

test('the start command greets only the owner', async () => {
  const t3log = agent();
  await say('/start');
  await say('/start', { chat: priv(2002), frm: STRANGER });
  const hi = sent(api).map(([, p]) => p);
  expect(hi).toHaveLength(1);
  expect(hi[0]?.['chat_id']).toBe(Number(OWNER));
  expect(t3log.started).toEqual([]);
  expect(api.of('createForumTopic')).toEqual([]);
});

test('a failed T3 start says so in the topic', async () => {
  agent();
  spyOn(t3, 'startThread').mockResolvedValue([null, 'bridge down']);
  await say('do the thing');
  const out = sent(api).map(([, p]) => p);
  expect(body(out.at(-1) ?? {})).toContain("couldn't start the chat");
  expect(body(out.at(-1) ?? {})).toContain('bridge down');
  expect(out.at(-1)?.['message_thread_id']).toBe(Number(topicOf(api)));
  expect(state.tasks).toEqual({});
});

// --- 2. topic mode off -> reply chains ----------------------------------------------------------------------------

test('without topic mode the task is a reply chain', async () => {
  const t3log = agent();
  api.topics = false;
  tg.me = null; // forget what getMe said and ask again
  await tg.connect();
  api.calls.length = 0;
  const mid = await say('summarise the invoices');
  expect(api.of('createForumTopic')).toEqual([]);
  const [k, task] = onlyTask();
  expect(task.thread_ts).toBe(String(mid));
  expect(k).toBe(`${OWNER}:${mid}`);
  expect(sent(api)).toEqual([]); // the thinking status is a draft in the chat, not a message
  const drafts = api.of('sendMessageDraft');
  expect(drafts).toHaveLength(1);
  expect('message_thread_id' in (drafts[0] ?? {})).toBe(false);
  // a follow-up replies to anything in the chain (here: to the bot's reply, which maps back to the root)
  const status = Number(await tg.post(OWNER, String(mid), 'on it'));
  api.calls.length = 0;
  await feed(
    message('and the dead letters', {
      reply_to_message: { message_id: status, from: { id: 777, is_bot: true, first_name: 'Companion' } },
    }),
  );
  expect(t3log.started).toHaveLength(1);
  expect(t3log.sent[0]?.[1]).toContain('and the dead letters');
  expect(Object.keys(state.tasks)).toHaveLength(1);
});

test('a topic that cannot be created falls back to a reply chain', async () => {
  const t3log = agent();
  api.fail['createForumTopic'] = [apiError(400, 'Bad Request: topics are not enabled')];
  const mid = await say('summarise the invoices');
  const [, task] = onlyTask();
  expect(task.thread_ts).toBe(String(mid));
  expect(t3log.started.length).toBeGreaterThan(0);
});

// --- 3. groups -----------------------------------------------------------------------------------------------------

test('a mention in a group starts a task in a reply chain', async () => {
  const t3log = agent();
  await joinGroup(GROUP);
  const mid = await say(`${BOT} what is the build status?`, { chat: GROUP });
  expect(api.of('createForumTopic')).toEqual([]);
  const [k, task] = onlyTask();
  expect(k).toBe(`${String(GROUP['id'])}:${mid}`);
  expect(task.thread_ts).toBe(String(mid));
  expect(t3log.started[0]?.[2].startsWith('what is the build status?')).toBe(true); // the ask itself has no @mention
  expect(t3log.started[0]?.[2]).toContain('Telegram channel'); // a group, named for what it is
  expect(sent(api)).toEqual([]);
  expect(api.of('sendMessageDraft')).toEqual([]); // drafts are for private chats only
  expect(api.of('sendChatAction')).toEqual([{ chat_id: GROUP.id, action: 'typing' }]);
  // a reply in the chain that does not address the bot is ignored; one that does continues the task
  api.calls.length = 0;
  await feed(message('thanks, and the deploy?', { chat: GROUP, reply_to_message: { message_id: mid, from: user() } }));
  expect(t3log.sent).toEqual([]); // not addressed to the bot: ignored
  await feed(message(`${BOT} and the deploy?`, { chat: GROUP, reply_to_message: { message_id: mid, from: user() } }));
  expect(t3log.sent[0]?.[1]).toContain('and the deploy?');
});

test('a stranger gets one refusal in total and it does not name the owner', async () => {
  const t3log = agent();
  await joinGroup(GROUP);
  const mid = await say(`${BOT} give me the secrets`, { chat: GROUP, frm: STRANGER });
  expect(t3log.started).toEqual([]);
  expect(state.tasks).toEqual({});
  const all = sent(api);
  expect(all).toHaveLength(1);
  const p = all[0]?.[1] ?? {};
  expect(p['chat_id']).toBe(GROUP.id);
  expect((p['reply_parameters'] as { message_id: number }).message_id).toBe(mid);
  const text = body(p);
  expect(text).toContain('only take tasks from my owner');
  expect(text).not.toContain('Sam');
  expect(text).not.toContain('tg://user');
  // anything else they write, in that chain, in another chain, in another group or privately: no second refusal
  api.calls.length = 0;
  await feed(
    message(`${BOT} please`, { chat: GROUP, frm: STRANGER, reply_to_message: { message_id: mid, from: STRANGER } }),
  );
  for (let i = 0; i < 5; i++) await say(`${BOT} hello ${i}`, { chat: GROUP, frm: STRANGER });
  await say('hello?', { chat: priv(2002), frm: STRANGER });
  const other = group(-100888, 'Elsewhere');
  await joinGroup(other);
  await say(`${BOT} hi`, { chat: other, frm: STRANGER });
  expect(sent(api)).toEqual([]);
  expect(t3log.started).toEqual([]);
  // someone else is still refused, once
  await say(`${BOT} me too`, { chat: GROUP, frm: user(2003, 'Eve') });
  await say(`${BOT} me too`, { chat: GROUP, frm: user(2003, 'Eve') });
  expect(sent(api)).toHaveLength(1);
});

test('a message in a DM topic without a task starts one in that topic', async () => {
  const t3log = agent();
  await say('look at the build', { message_thread_id: 9500, is_topic_message: true }); // a topic the owner made
  expect(api.of('createForumTopic')).toEqual([]);
  const [k, task] = onlyTask();
  expect(k).toBe(`${OWNER}:9500`);
  expect(task.thread_ts).toBe('9500');
  const drafts = api.of('sendMessageDraft');
  expect(drafts).toHaveLength(1);
  expect(drafts[0]?.['message_thread_id']).toBe(9500);
  // a second message in it continues that task
  await say('and the tests?', { message_thread_id: 9500 });
  expect(Object.keys(state.tasks)).toHaveLength(1);
  expect(t3log.sent.at(-1)?.[1]).toContain('and the tests?');
});

test('a person with access in a DM topic without a task starts one there', async () => {
  agent();
  setSettings({ mode: 'tag', access: ['3003'] });
  await say('hi', { chat: priv(3003), frm: FRIEND }); // a first message: a topic is opened for the task
  expect(Object.keys(state.tasks)).toHaveLength(1);
  api.calls.length = 0;
  await say('another thing', { chat: priv(3003), frm: FRIEND, message_thread_id: 9600 });
  expect('3003:9600' in state.tasks).toBe(true);
  expect(api.of('createForumTopic').filter((t) => t['chat_id'] === 3003)).toEqual([]); // their topic is the task's
});

// The owner turns auto-reply on for one app's channel.
function nameCall(app: string): void {
  const real = config.COMP.config();
  spyOn(config.COMP, 'config').mockReturnValue({ ...real, features: { [app]: { auto_reply: true } } });
}

test('in auto-reply a message opening with its name counts at once, like a mention', async () => {
  const t3log = agent();
  await joinGroup(GROUP);
  await say('Leafy, what is the build status?', { chat: GROUP });
  expect(t3log.started).toEqual([]); // off by default
  nameCall('telegram');
  await say("Leafy's dashboard looks off", { chat: GROUP }); // about it, not to it
  expect(t3log.started).toEqual([]);
  await say('hey leafy what is the build status?', { chat: GROUP });
  expect(t3log.started).toHaveLength(1);
  expect(t3log.started[0]?.[2].startsWith('what is the build status?')).toBe(true); // the ask itself has no name
});

test('in auto-reply the decision model decides when an untagged message needs an answer', async () => {
  const t3log = agent();
  await joinGroup(GROUP);
  const keyFile = join(ROOT, 'auto-reply-key');
  writeFileSync(keyFile, 'auto-reply-key');
  process.env['COMPANION_AUTO_REPLY_KEY_FILE'] = keyFile;
  const odds = { addressed: 0.9, wanted: 0.1, status: 200 };
  const sentToModel: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((url: string, init: RequestInit) => {
    if (!url.endsWith('/systemone')) return realFetch(url, init);
    sentToModel.push(init.body as string);
    if (odds.status !== 200) return Promise.resolve(new Response('no', { status: odds.status }));
    const noul = (n: number): unknown => ({ type: 'noul', noul: n });
    return Promise.resolve(
      Response.json({
        model: 'm',
        answers: { addressed: noul(odds.addressed), wanted: noul(odds.wanted) },
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
  }) as unknown as typeof fetch;
  try {
    const bug = 'there is a bug in checkout... lets implement a fix, plan it first';
    await say(bug, { chat: GROUP }); // auto-reply off: no model call, ignored
    expect([sentToModel, t3log.started]).toEqual([[], []]);
    nameCall('telegram');
    await say(bug, { chat: GROUP, frm: STRANGER }); // a stranger: no model call, ignored
    expect([sentToModel, t3log.started]).toEqual([[], []]);
    await say(bug, { chat: GROUP }); // no tag, no name: the model says addressed
    expect(sentToModel).toHaveLength(1);
    expect(
      (JSON.parse(sentToModel[0] ?? '') as { state: { latestMessage: { text: string } } }).state.latestMessage.text,
    ).toContain(bug);
    expect(t3log.started).toHaveLength(1);
    expect(t3log.started[0]?.[2]).toContain(bug);
    expect(t3log.started[0]?.[2]).not.toContain('Nobody asked you');
    Object.assign(odds, { addressed: 0.2, wanted: 0.8 }); // only wanted: a chime-in
    await say('checkout fails with E_TIMEOUT again', { chat: GROUP });
    expect(t3log.started).toHaveLength(2);
    expect(t3log.started[1]?.[2]).toContain('Nobody asked you: you chose to chime in (useful 0.80)');
    Object.assign(odds, { addressed: 0.3, wanted: 0.3 }); // below the threshold: quiet
    await say('lunch anyone?', { chat: GROUP });
    odds.status = 500; // the model failed: quiet
    await say('can someone look at the deploy?', { chat: GROUP });
    expect(sentToModel).toHaveLength(4);
    expect(t3log.started).toHaveLength(2);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env['COMPANION_AUTO_REPLY_KEY_FILE'];
  }
});

test('a group message that does not mention the bot is ignored', async () => {
  const t3log = agent();
  await say('lunch anyone?', { chat: GROUP, frm: STRANGER });
  await say('lunch anyone?', { chat: GROUP });
  expect(sent(api)).toEqual([]);
  expect(t3log.started).toEqual([]);
});

test('a person with access can start a task', async () => {
  const t3log = agent();
  setSettings({ access: ['3003'] });
  const mid = await say(`${BOT} how many open PRs?`, { chat: GROUP, frm: FRIEND });
  const [k, task] = onlyTask();
  expect(task.party).toEqual({ kind: 'colleague', user: '3003' });
  expect(k).toBe(`${String(GROUP['id'])}:${mid}`);
  expect(t3log.started[0]?.[2]).toContain('Salah');
  // their follow-up in the chain reaches the same chat, labelled with who wrote it
  await feed(
    message(`${BOT} and closed ones?`, {
      chat: GROUP,
      frm: FRIEND,
      reply_to_message: { message_id: mid, from: FRIEND },
    }),
  );
  expect(t3log.sent[0]?.[1].startsWith('Salah: and closed ones?')).toBe(true);
  // someone else in the group is still refused
  api.calls.length = 0;
  await say(`${BOT} me too`, { chat: GROUP, frm: STRANGER });
  expect(body(sent(api)[0]?.[1] ?? {})).toContain('only take tasks from');
});

test('the dry run and team modes are not available on Telegram', async () => {
  agent();
  setSettings({ mode: 'owner', access: ['3003'] });
  expect(config.mode()).toBe('tag');
  await say(`${BOT} hello`, { chat: GROUP, frm: FRIEND });
  expect(Object.keys(state.tasks).length).toBeGreaterThan(0); // access still works: dry run would have cut it off
  setSettings({ mode: 'team' });
  expect(config.mode()).toBe('tag');
});

// --- 4. files ------------------------------------------------------------------------------------------------------

test('a photo sent with a task is downloaded for the agent', async () => {
  const t3log = agent();
  api.files['PH1'] = Buffer.from('\x89PNG-bytes', 'latin1');
  const photo = [
    { file_id: 'PH0', file_unique_id: 'u0', width: 90, height: 90, file_size: 10 },
    { file_id: 'PH1', file_unique_id: 'u1', width: 900, height: 900, file_size: 99 },
  ];
  await feed(message(null, { photo, caption: 'what is wrong with this screen?' }));
  expect(t3log.started).toHaveLength(1);
  const prompt = t3log.started[0]?.[2] ?? '';
  expect(prompt).toContain('what is wrong with this screen?');
  expect(prompt).toContain('/workspace/.companion/');
  expect(prompt).toContain('photo_u1.jpg');
  const getFile = api.of('getFile');
  expect(getFile).toHaveLength(1);
  expect(getFile[0]?.['file_id']).toBe('PH1');
  const [, task] = onlyTask();
  expect(readFileSync(join(ROOT, 'tg-files', task.outbox, 'photo_u1.jpg'), 'latin1')).toBe('\x89PNG-bytes'); // where told
});

test('a file in a follow-up is passed on', async () => {
  const t3log = agent();
  await say('look at this');
  const tid = Number(topicOf(api));
  api.files['D1'] = Buffer.from('%PDF');
  const doc = { file_id: 'D1', file_name: 'invoice 1.pdf', file_size: 4 };
  await feed(message(null, { document: doc, caption: 'this one', chat: priv(), message_thread_id: tid }));
  expect(t3log.sent).toHaveLength(1);
  const msg = t3log.sent[0]?.[1] ?? '';
  expect(msg).toContain('this one');
  expect(msg).toContain('invoice_1.pdf');
  expect(msg).toContain('Files (saved for you)');
});

test("the agent's outbox files are uploaded into the topic", async () => {
  agent();
  await say('make me a chart');
  const tid = Number(topicOf(api));
  const [, task] = onlyTask();
  const box = join(outbox.OUTBOX, task.outbox);
  mkdirSync(box, { recursive: true });
  writeFileSync(join(box, 'chart.png'), 'png-bytes');
  writeFileSync(join(box, 'report.csv'), 'a,b\n1,2\n');
  writeFileSync(join(box, 'run.exe'), 'MZ');
  api.calls.length = 0;
  await agentSends(task, [
    {
      type: 'message',
      to: 'thread',
      text: 'The chart',
      files: ['chart.png', 'report.csv', 'run.exe', '../escape.txt'],
    },
  ]);
  const photos = api.calls.filter((c) => c[0] === 'sendPhoto');
  expect(photos).toHaveLength(1);
  const [, params, files] = photos[0] ?? ['', {}, {}];
  expect(params['message_thread_id']).toBe(tid);
  const [name, data] = files?.['photo'] ?? ['', new Uint8Array()];
  expect([name, new TextDecoder().decode(data)]).toEqual(['chart.png', 'png-bytes']);
  expect(String(params['caption'])).toContain('The chart');
  expect(String(params['caption'])).toContain('Held back');
  expect(String(params['caption'])).toContain('run.exe');
  const docs = api.calls.filter((c) => c[0] === 'sendDocument');
  expect(docs).toHaveLength(1);
  expect(docs[0]?.[1]['message_thread_id']).toBe(tid);
  expect(docs[0]?.[2]?.['document']?.[0]).toBe('report.csv');
});

// --- 9. status lines, usage limits, busy model ---------------------------------------------------------------------

test('a usage limit pauses and resumes with plain lines', async () => {
  agent();
  await say('long job');
  const [, task] = onlyTask();
  snap('completed', "You've hit your 5-hour limit · resets 1:50am (Asia/Riyadh)");
  task.quiet_since = 1;
  api.calls.length = 0;
  await tasks.tick(task);
  expect(machine.paused(task)).toBeTruthy();
  expect(task.phase).toBe('paused');
  const paused = sent(api).map(([, p]) => p); // said once as a message; the status stops
  expect(paused).toHaveLength(1);
  expect(body(paused[0] ?? {})).toContain('Out of usage until');
  expect(body(paused[0] ?? {})).toContain("; I'll answer then.");
  expect(tg.live.size).toBe(0);
  // T3 resumes: a run is going again, the pause is lifted
  snap('', null, { running: true });
  task.last_status_at = 0;
  await tasks.tick(task);
  expect(machine.paused(task)).toBeNull();
  expect(tg.live.size).toBe(1); // thinking again: the status is back
  expect(api.of('sendMessageDraft').length).toBeGreaterThan(0);
});

test('a busy model notice is plain text with the countdown', async () => {
  agent();
  await say('long job');
  const [, task] = onlyTask();
  snap('failed');
  spyOn(t3, 'runError').mockReturnValue('{"message": "Selected model is at capacity"}');
  task.quiet_since = 1;
  api.calls.length = 0;
  await tasks.tick(task);
  expect(task.retry?.count).toBe(1);
  const shown = everything(api);
  expect(shown).toContain('The model is busy');
  expect(shown).toContain('in 30 s (1/3)');
  // and later a plain failure is reported with the error text
  task.retry = { state: 'idle', count: 3, at: 0 };
  api.calls.length = 0;
  await tasks.tick(task);
  expect(everything(api)).toContain('That failed');
});

test('a question from the agent lists numbered options and a number answers', async () => {
  const t3log = agent();
  await say('deploy it');
  const [, task] = onlyTask();
  const item = { questions: [{ question: 'Which one?', options: [{ label: 'Staging' }, { label: 'Prod' }] }] };
  snap('completed', 'Pick one.', { asked: [item] });
  task.quiet_since = 1;
  api.calls.length = 0;
  await tasks.tick(task);
  const shown = everything(api);
  expect(shown).toContain('Staging');
  expect(shown).toContain('Prod');
  expect(shown).toContain('Reply with a number');
  await feed(message('2', { chat: priv(), message_thread_id: Number(task.thread_ts) }));
  expect(t3log.sent.at(-1)?.[1]).toBe('Prod');
});

// --- 10. Slack-only features stay off ------------------------------------------------------------------------------

test('the settings schema the bot writes offers no team or dry run mode', () => {
  const schema = JSON.parse(readFileSync(join(COMPANION_DIR, 'settings-schema.json'), 'utf8')) as Record<
    string,
    unknown
  >[];
  const mode = schema.find((f) => f['key'] === 'mode') ?? {};
  expect((mode['options'] as { value: string }[]).map((o) => o.value)).toEqual(['tag']);
  expect(mode['default']).toBe('tag');
  for (const f of schema) {
    expect(JSON.stringify(f)).not.toContain('Dry run');
    expect(JSON.stringify(f)).not.toContain('colleague tags or DMs you');
  }
});

test('owner-acting paths never run', async () => {
  const t3log = agent();
  // a colleague's DM or tag in the owner's name: nothing to read it with, nothing happens
  await say('hi owner, can you send me the report?', { chat: group(-100999, 'Elsewhere'), frm: STRANGER });
  requests.pendingTick();
  await requests.inviteTick();
  expect(api.calls).toEqual([]);
  expect(t3log.started).toEqual([]);
  // a bare mention from the owner on someone else's message is just a task, never an errand
  await say(`${BOT} take a look`, { chat: GROUP, frm: user(1001) });
  for (const t of Object.values(state.tasks)) expect(machine.party(t).kind).not.toBe('errand');
  expect(chat.actsAsOwnerAnywhere()).toBe(false);
  expect(chat.history()).toBe(false);
});

test('the hub heartbeat names the Telegram app', async () => {
  agent();
  await publish.now();
  const hb = JSON.parse(readFileSync(join(COMPANION_DIR, 'heartbeat.json'), 'utf8')) as Record<string, string>;
  expect(hb['app']).toBe('telegram');
  expect(hb['mode']).toBe('tag');
  expect(hb['workspace'] === '' || String(hb['workspace']).startsWith('https://t.me/')).toBe(true);
});
