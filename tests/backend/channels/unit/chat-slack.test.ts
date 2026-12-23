// The Slack transport behind chat/index.ts, and the rule that shared code only talks to chat.
import {
  COMPANION_DIR,
  OWNER,
  bot,
  fresh,
  got,
  receive,
  slack,
  t3Quiet,
  user,
} from '#tests/backend/support/companion/harness.ts';
import { companionFiles, companionSource } from '#tests/backend/support/companion/source.ts';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { AGENT_FILES, FILES } from '#tests/backend/support/companion/env.ts';
import { asks, publish, routing } from '#backend/src/features/companions/index.ts';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import { channelContext } from '#backend/src/features/channels/utils/companion-context.ts';
import { COMPANION_APP } from '@agentlab/platform/chat/slack/fake';
import { App } from '@slack/bolt';
import { WebClient } from '@slack/web-api';
import * as time from '@agentlab/platform/io/time';
import { resendWhenReady, type SocketSender } from '@agentlab/platform/chat/slack/link';
import { SlackTransport } from '@agentlab/platform/chat/slack/transport';
import { TelegramTransport } from '@agentlab/platform/chat/telegram/transport';
import type { Transport } from '@agentlab/platform/chat';
import { WhatsappTransport } from '@agentlab/platform/chat/whatsapp/transport';
import * as drafts from '#backend/src/features/posts/utils/drafts.ts';
import * as posts from '#backend/src/features/posts/utils/posts.ts';
import * as requests from '#backend/src/features/cases/utils/requests.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { settled, tasking as tasks, type Json, type Message, type Task } from '#backend/src/features/tasks/index.ts';
import { knowPeople } from '#tests/backend/support/companion/helpers-routing.ts';

// main.ts, chat/adapters.ts: the start, where each app's transport is made
const SLACK_ONLY = new Set([
  'chat/slack.ts',
  'features/cases/utils/slack-mirror.ts',
  'features/channels/utils/slack-ref.ts',
  'features/channels/utils/remote-slack.ts',
  'features/cases/utils/requests.ts',
  'features/cases/utils/errands.ts',
  'features/cases/utils/vacation.ts',
  'features/cases/utils/vacation-reply.ts',
  'features/cases/utils/vacation-review.ts',
  'chat/adapters.ts',
  'features/channels/utils/chat.ts',
  'main.ts',
]);
const BLOCK_KIT = /['"]?type['"]?\s*:\s*['"](section|context|actions|markdown|mrkdwn|image|rich_text)['"]/;
const route = (m: Message) => routing.route(m);

function s(): SlackTransport {
  if (!slack) throw new Error('no Slack in this suite');
  return slack;
}

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  await knowPeople();
});

afterEach(() => {
  mock.restore();
});

function sharedModules(): string[] {
  return companionFiles().filter((n) => !SLACK_ONLY.has(n) && !/(^|\/)(telegram|whatsapp|discord)/.test(n));
}

// Socket Mode's client as far as a send sees it: down until `reconnect`, then sending on the new connection.
function socket(): { client: SocketSender; sent: string[]; reconnect: () => void } {
  let up = false;
  const sent: string[] = [];
  const waiting = new Set<() => void>();
  const client: SocketSender = {
    websocket: { isActive: () => up },
    send: (id) => {
      if (!up) {
        const e = Object.assign(new Error('no active connection'), {
          code: 'slack_socket_mode_send_while_not_ready_error',
        });
        return Promise.reject(e);
      }
      sent.push(id);
      return Promise.resolve();
    },
    once: (_event, fn) => waiting.add(fn),
    off: (_event, fn) => waiting.delete(fn),
  };
  const reconnect = (): void => {
    up = true;
    for (const fn of waiting) fn();
    waiting.clear();
  };
  return { client, sent, reconnect };
}

test('an ack sent while the Slack socket reconnects goes out on the new connection, not lost', async () => {
  const { client, sent, reconnect } = socket();
  resendWhenReady(client, 5_000);
  const ack = client.send('envelope-1', {});
  await Bun.sleep(20);
  expect(sent).toEqual([]); // waiting, not failed
  reconnect();
  await ack;
  expect(sent).toEqual(['envelope-1']);
  expect(await client.send('envelope-2', {}).then(() => 'sent')).toBe('sent');
});

test('an ack still fails when the socket stays down, and other errors pass through', async () => {
  const { client } = socket();
  resendWhenReady(client, 30);
  const why = (p: Promise<void>): Promise<string> =>
    p.then(
      () => '',
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
  expect(await why(client.send('envelope-1', {}))).toContain('was not back within');
  const broken = socket().client;
  broken.send = () => Promise.reject(new Error('socket error'));
  resendWhenReady(broken, 30);
  expect(await why(broken.send('envelope-2', {}))).toBe('socket error');
});

test('shared modules never touch Slack itself', () => {
  const shared = sharedModules();
  expect(shared.length).toBeGreaterThan(20);
  for (const name of shared) {
    const src = companionSource(name);
    const where = `${name}: `;
    expect(where + String(/from '\.\/chat\/slack\.ts'|from '\.\/slack\.ts'|@slack\//.test(src))).toBe(`${where}false`);
    expect(where + String(/<@\$\{|<@[A-Z]|<#\$\{|<#[A-Z]|startsWith\(['"]D['"]\)/.test(src))).toBe(`${where}false`);
    expect(where + String(BLOCK_KIT.test(src))).toBe(`${where}false`);
  }
});

// The transport methods chat/index.ts calls (its flags left out).
function calledByChat(): Set<string> {
  const src = companionSource('features/channels/utils/chat.ts');
  const called = new Set([...src.matchAll(/\b(?:t|on\([^()]*\))\.(\w+)/g)].flatMap((m) => m[1] ?? []));
  for (const flag of called) if (/^[A-Z_]+$/.test(flag)) called.delete(flag);
  return called;
}

test('Slack implements everything chat calls', () => {
  const called = calledByChat();
  for (const n of ['post', 'upload', 'replies', 'onChange', 'threadMessages']) expect(called).toContain(n);
  for (const name of called)
    expect(`${name}: ${typeof (SlackTransport.prototype as unknown as Json)[name]}`).toBe(`${name}: function`);
  const t = s();
  expect([t.APP, t.HISTORY, t.ACTS_AS_OWNER, t.KNOWS_DELETIONS]).toEqual(['Slack', true, true, true]);
  expect([t.PUBLIC_BOT, t.TOPICS]).toEqual([false, false]);
  expect(chat.KEYS).toEqual(['slack']);
  expect(chat.APP()).toBe('Slack');
  expect(chat.slackTransport()).toBe(s());
});

// The parameters line up by type (`implements Transport`); this checks every method chat calls is there.
test.each([
  ['telegram', TelegramTransport],
  ['whatsapp', WhatsappTransport],
])('%s implements what chat calls', (_name, other) => {
  const called = calledByChat();
  for (const name of called)
    expect(`${name}: ${typeof (other.prototype as unknown as Json)[name]}`).toBe(`${name}: function`);
  expect(s().GONE.length).toBeGreaterThan(0); // each app's own "gone" error texts
  expect(chat.KEYS).toEqual(['slack']); // the other transports are imported here, not run
});

// --- what comes in ------------------------------------------------------------------------------------------------

function event(more: Json = {}): Json {
  return { channel: 'C1', ts: '10.1', user: 'U_ALEX', text: '<@BCOMPANION> fix <https://x.io|the bug>', ...more };
}

async function incoming(handler: (m: Message) => void, ev: Json, mentioned: boolean): Promise<void> {
  await s().incoming(
    (m) => {
      handler(m);
      return Promise.resolve();
    },
    ev,
    mentioned,
  );
}

test('a message is normalised for the core', async () => {
  const got: Message[] = [];
  await incoming((m) => got.push(m), event({ thread_ts: '9.0', files: [{ id: 'F1' }] }), true);
  expect(got).toHaveLength(1);
  expect(got[0]).toEqual({
    channel: 'C1',
    ts: '10.1',
    thread: '9.0',
    user: 'U_ALEX',
    text: 'fix the bug (https://x.io)',
    raw_text: String(event()['text']),
    files: [{ id: 'F1' }],
    mentioned: true,
    dm: false,
    bot: false,
    native: event({ thread_ts: '9.0', files: [{ id: 'F1' }] }),
  });
  await incoming((m) => got.push(m), event({ ts: '11.1', channel: 'D1', text: 'hi' }), false);
  expect([got[1]?.dm, got[1]?.thread, got[1]?.mentioned, got[1]?.text]).toEqual([true, null, false, 'hi']);
  expect(chat.ask(got[0]?.raw_text)).toBe(got[0]?.text ?? '');
});

test('duplicates, bots and edits are dropped before the handler', async () => {
  const got: Message[] = [];
  const add = (m: Message) => got.push(m);
  await incoming(add, event(), true);
  await incoming(add, event(), false); // the same message arriving as `message` as well as `app_mention`
  await incoming(add, event({ ts: '12.1', bot_id: 'B1' }), false);
  await incoming(add, event({ ts: '13.1', subtype: 'message_changed' }), false);
  await incoming(add, { channel: 'C1', subtype: 'message_deleted', deleted_ts: '10.1' }, false);
  expect(got).toHaveLength(1);
});

// A message an app posts as a person (a user-token app): the person's user, an app that isn't the companion's.
const viaApp = (more: Json = {}): Json =>
  event({ ts: '16.1', bot_id: 'B_APP', app_id: 'A_THIRD_PARTY', bot_profile: { name: 'Some Assistant' }, ...more });

test("a person's message sent through an app acting as them is delivered as theirs", async () => {
  const got: Message[] = [];
  await incoming((m) => got.push(m), viaApp(), false);
  await incoming((m) => got.push(m), viaApp({ ts: '16.2', user: OWNER }), false);
  expect(got.map((m) => [m.user, m.bot])).toEqual([
    ['U_ALEX', false],
    [OWNER, false],
  ]);
});

test("the companion's own app posting with the owner's token is dropped", async () => {
  const got: Message[] = [];
  await incoming((m) => got.push(m), viaApp({ user: OWNER, bot_id: 'B_COMPANION', app_id: COMPANION_APP }), false);
  expect(got).toEqual([]);
});

test("a bot user's message and an app's without a person are dropped", async () => {
  const got: Message[] = [];
  const add = (m: Message) => got.push(m);
  await incoming(add, viaApp({ ts: '17.1', user: 'U_INTEGRATION_BOT', app_id: 'A_INTEGRATION' }), false); // a synced comment
  await incoming(add, viaApp({ ts: '17.2', user: 'BCOMPANION' }), false);
  await incoming(add, viaApp({ ts: '17.3', user: undefined }), false);
  await incoming(add, viaApp({ ts: '17.4', app_id: undefined }), false);
  expect(got).toEqual([]);
});

test('a user Slack cannot describe is taken for a bot, and each user is read once', async () => {
  const got: Message[] = [];
  await incoming((m) => got.push(m), viaApp({ ts: '18.0' }), false); // the app's own id is known now
  got.length = 0;
  const info = spyOn(bot.users, 'info');
  info.mockRejectedValueOnce(new Error('ratelimited'));
  await incoming((m) => got.push(m), viaApp({ ts: '18.1', user: 'U_NEW' }), false);
  expect(got).toEqual([]);
  info.mockClear();
  await incoming((m) => got.push(m), viaApp({ ts: '18.2', user: 'U_NEW' }), false);
  await incoming((m) => got.push(m), viaApp({ ts: '18.3', user: 'U_NEW' }), false);
  expect(got.map((m) => m.ts)).toEqual(['18.2', '18.3']);
  expect(info.mock.calls.map(([a]) => a.user).filter((u) => u === 'U_NEW')).toHaveLength(1);
});

test("a thread read back names the person who wrote through an app, and the app's own posts stay bots", async () => {
  bot
    .thread('C1', '1.0')
    .push(
      viaApp({ ts: '1.1', thread_ts: '1.0' }),
      { ts: '1.2', thread_ts: '1.0', user: OWNER, bot_id: 'B_COMPANION', app_id: COMPANION_APP, text: 'a reply' },
      { ts: '1.3', thread_ts: '1.0', bot_id: 'B9', app_id: 'A9', bot_profile: { name: 'Sentry' }, text: 'Error' },
    );
  const read = (await s().replies('C1', '1.0')) ?? [];
  expect(read.map((m) => [m.ts, m.name, m.bot])).toEqual([
    ['1.1', 'Alex', false],
    ['1.2', 'Sam', true],
    ['1.3', 'Sentry', true],
  ]);
});

test('an edit that adds the tag arrives once as a new tagged message', async () => {
  const got: Message[] = [];
  const edit = {
    channel: 'C1',
    subtype: 'message_changed',
    message: { ts: '14.1', user: 'U_ALEX', text: '<@BCOMPANION> do it' },
    previous_message: { ts: '14.1', user: 'U_ALEX', text: 'do it' },
  };
  await incoming((m) => got.push(m), edit, false);
  await incoming((m) => got.push(m), { ...edit }, false);
  expect(got.map((m) => [m.ts, m.mentioned, m.text])).toEqual([['14.1', true, 'do it']]);
});

test('every message event and every post is a change', async () => {
  const seen: [string, string][] = [];
  s().onChange((ch, ts) => {
    seen.push([ch, ts]);
  });
  const none = () => {};
  await incoming(none, event({ thread_ts: '9.0' }), true);
  await incoming(none, { channel: 'C1', subtype: 'message_deleted', deleted_ts: '8.0' }, false);
  await incoming(
    none,
    { channel: 'C1', subtype: 'message_changed', message: { ts: '7.0', thread_ts: '6.0', text: 'x' } },
    false,
  );
  expect(seen).toEqual([
    ['C1', '9.0'],
    ['C1', '8.0'],
    ['C1', '6.0'],
  ]);
  seen.length = 0;
  const ts = (await chat.post('C2', '5.0', 'hi')) ?? '';
  await chat.update('C2', ts, 'hi again');
  const file = join(COMPANION_DIR, 'a.txt');
  writeFileSync(file, 'x');
  await chat.upload('C2', '5.0', [file]);
  expect(seen).toEqual([
    ['C2', '5.0'],
    ['C2', ts],
    ['C2', '5.0'],
  ]);
});

test('routing takes its messages from chat', () => {
  expect(s().actions.some(([m]) => m === 'poll_close')).toBe(true);
  const handlers = (s() as unknown as { handlers: unknown[] }).handlers;
  expect(handlers).toContain(routing.route);
});

test('a button press becomes an action', () => {
  const body = {
    user: { id: OWNER },
    actions: [{ action_id: 'go', value: 'v' }],
    channel: { id: 'D_OWNER' },
    container: { message_ts: '3.0' },
    message: { ts: '3.0', thread_ts: '1.0' },
  };
  expect(s().action(body)).toEqual({
    action: 'go',
    value: 'v',
    user: OWNER,
    channel: 'D_OWNER',
    ts: '3.0',
    thread: '1.0',
  });
});

test('a missed DM is replayed through the handler', async () => {
  const got: Message[] = [];
  const handlers = (s() as unknown as { handlers: ((m: Message) => Promise<void>)[] }).handlers;
  const kept = [...handlers];
  handlers.splice(0, handlers.length, (m) => {
    got.push(m);
    return Promise.resolve();
  });
  const history = [
    { ts: '3.0', user: 'U_ALEX', text: 'and this' },
    { ts: '2.0', user: 'U_ALEX', text: '<@BCOMPANION> this' },
    { ts: '1.0', user: 'BCOMPANION', bot_id: 'B', text: 'earlier reply' },
  ];
  spyOn(bot.conversations, 'history').mockResolvedValue({ ok: true, messages: history });
  try {
    await chat.replay('D_ALEXBOT');
    await settled();
  } finally {
    handlers.splice(0, handlers.length, ...kept);
  }
  expect(got.map((m) => [m.ts, m.mentioned, m.dm])).toEqual([
    ['2.0', true, true],
    ['3.0', false, true],
  ]);
});

// --- what is read back --------------------------------------------------------------------------------------------

test("thread messages are normalised with Slack's own kept", async () => {
  bot.say('C1', '1.0', '1.0', 'U_ALEX', '<@BCOMPANION> look', [{ id: 'F1', name: 'a.png' }]);
  bot.say('C1', '1.0', '2.0', 'U_ALEX', 'and <@U9>');
  await chat.post('C1', '1.0', 'On it', { md: 'On it' });
  const msgs = (await chat.replies('C1', '1.0')) ?? [];
  expect(msgs.map((m) => [m.ts, m.user, m.me, m.bot, m.mentioned])).toEqual([
    ['1.0', 'U_ALEX', false, false, true],
    ['2.0', 'U_ALEX', false, false, false],
    ['1.0', 'BCOMPANION', true, true, false], // FakeSlack numbers its own posts from 1.0
  ]);
  const first = got(msgs[0], 'reply');
  expect([first.name, first.text, first.raw_text]).toEqual(['Alex', 'look', '<@BCOMPANION> look']);
  expect(first.files).toEqual([{ id: 'F1', name: 'a.png' }]);
  expect(first.native?.['ts']).toBe('1.0');
  expect(msgs[1]?.text).toBe('and @U9'); // mentions read as names (FakeSlack names a stranger by id)
  expect(msgs.some((m) => m.edited || m.deleted || m.notice)).toBe(false);
  const tomb = s().threadMessage({ ts: '4.0', subtype: 'tombstone', text: 'This message was deleted.' });
  const join_ = s().threadMessage({ ts: '5.0', subtype: 'channel_join', user: 'U_ALI', text: 'joined' });
  expect([tomb.deleted, tomb.notice, join_.notice, join_.deleted]).toEqual([true, false, true, false]);
});

test("the lead-up is the asker's own untagged run before the tag", () => {
  const m = (ts: string, who: string, text: string, more: Json = {}) =>
    s().threadMessage({ ts, user: who, text, ...more });
  const msgs = [
    m('1.0', 'U_ALEX', 'old words'),
    m('2.0', 'U_ALI', 'someone else'),
    m('3.0', 'U_ALEX', 'readme is too long'),
    m('4.0', 'U_ALEX', 'compare them'),
    m('5.0', 'U_ALEX', '<@BCOMPANION>'),
  ];
  expect(chat.leadUp(msgs, 'U_ALEX', '5.0').map((x) => x.ts)).toEqual(['3.0', '4.0']);
  msgs.splice(4, 0, m('4.5', 'U_ALEX', 'hi', { subtype: 'channel_join' }));
  expect(chat.leadUp(msgs, 'U_ALEX', '5.0')).toEqual([]);
});

test('since last fetches the replies after the last one acted on', async () => {
  const seen: Json = {};
  spyOn(bot.conversations, 'replies').mockImplementation((kw: Json) => {
    Object.assign(seen, kw);
    return Promise.resolve({
      ok: true,
      messages: [
        { ts: '10.0', user: 'U_ALEX', text: 'old' },
        { ts: '11.0', user: 'U_ALEX', text: 'new' },
      ],
    });
  });
  const task = { channel: 'C1', thread_ts: '9.0', trigger_ts: '10.0' } as Task;
  const [lines] = await tasks.sinceLast(task, '12.0', 'f');
  expect([seen['oldest'], seen['limit'], seen['ts']]).toEqual(['10.0', 200, '9.0']);
  expect(lines).toHaveLength(1);
  expect(lines[0]?.endsWith('Alex: new')).toBe(true);
  for (const k of Object.keys(seen)) delete seen[k];
  await chat.threadMessages('C1', '9.0', '12.0'); // no cursor: no `oldest`
  expect('oldest' in seen).toBe(false);
});

test("a transcript reads Slack's own message", async () => {
  const app = { ts: '1.0', bot_id: 'B9', bot_profile: { name: 'Sentry' }, text: 'Error', attachments: [{ text: 'x' }] };
  const [lines] = await chat.transcript([s().threadMessage(app)]);
  expect(lines[0]?.endsWith('] Sentry (app): Error\nx')).toBe(true);
});

// --- what goes out ------------------------------------------------------------------------------------------------

test('buttons become an actions block and startThread is a top-level post', async () => {
  const [thread, ts] = await chat.startThread('D_OWNER', 'Title', 'fallback', {
    md: '**hi**',
    note: 'see [docs](https://d.io)',
    buttons: [
      ['go', 'Go', 'v', 'primary'],
      ['no', 'No', 'v', null],
    ],
  });
  expect([thread, ts]).toEqual(['1.0', '1.0']);
  expect(bot.messages).toHaveLength(1);
  const m = bot.messages[0] as Json;
  expect(m['thread_ts'] ?? null).toBeNull();
  expect([m['unfurl_links'], m['unfurl_media']]).toEqual([false, false]);
  const blocks = m['blocks'] as Json[];
  expect(blocks.map((b) => b['type'])).toEqual(['markdown', 'context', 'actions']);
  expect((blocks[1]?.['elements'] as Json[] | undefined)?.[0]?.['text']).toBe('see <https://d.io|docs>');
  expect((blocks[2]?.['elements'] as Json[] | undefined)?.map((e) => [e['action_id'], e['style'] ?? null])).toEqual([
    ['go', 'primary'],
    ['no', null],
  ]);
  expect(await chat.update('D_OWNER', ts ?? '', 'done', { note: 'done' })).toBe(true); // no buttons: they are removed
  expect((bot.updates.at(-1)?.['blocks'] as Json[] | undefined)?.map((b) => b['type'])).toEqual(['context']);
  await chat.post('C1', null, 'x', { md: 'a', previews: true }); // media links unfurl, as cards always did
  expect('unfurl_media' in (bot.messages.at(-1) ?? {})).toBe(false);
  expect(bot.messages.at(-1)?.['unfurl_links']).toBe(false);
});

test('a note line keeps Slack links in its notification text', async () => {
  await chat.noteOnly('C1', '1.0', ':link: Opened [PR #5](https://gh/5)');
  const m = bot.messages.at(-1) as Json;
  expect(m['text']).toBe('Opened <https://gh/5|PR #5>');
  expect(m['blocks']).toEqual([
    { type: 'context', elements: [{ type: 'mrkdwn', text: `:link: ${String(m['text'])}` }] },
  ]);
});

test('a refused post says why Slack refused', async () => {
  spyOn(bot.chat, 'postMessage').mockImplementation(() =>
    Promise.reject(
      Object.assign(new Error('An API error occurred: not_in_channel'), {
        data: { ok: false, error: 'not_in_channel' },
      }),
    ),
  );
  expect(await chat.post('C_TECH', null, 'Hello', { md: 'Hello' })).toBeNull();
  expect(chat.lastError()).toContain('not_in_channel');
});

test("a raw API call Slack refuses comes back as Slack's answer, so a companion reads why", async () => {
  let refuse = true;
  const client = new WebClient('xoxb-test', {
    retryConfig: { retries: 0 },
    fetch: () =>
      Promise.resolve(Response.json(refuse ? { ok: false, error: 'channel_not_found' } : { ok: true, messages: [] })),
  });
  const t = new SlackTransport(channelContext('slack'), {
    client,
    user: null,
    app: new App({ token: 'xoxb-test', appToken: 'xapp-test', socketMode: true, tokenVerificationEnabled: false }),
  });
  expect(await t.api('conversations.history', { channel: 'D_SOMEONE' }, false)).toMatchObject({
    ok: false,
    error: 'channel_not_found',
  });
  refuse = false;
  expect(await t.api('conversations.history', { channel: 'D_SOMEONE' }, false)).toMatchObject({ ok: true });
});

test('an upload finds its message only for a top-level video, when asked', async () => {
  const calls: string[] = [];
  spyOn(bot.files, 'info').mockImplementation(({ file }: { file: string }) => {
    calls.push(file);
    return Promise.resolve({ ok: true, file: { shares: {} } });
  });
  spyOn(time, 'pause').mockResolvedValue(undefined);
  const shot = join(COMPANION_DIR, 'a.png');
  const clip = join(COMPANION_DIR, 'b.mp4');
  writeFileSync(shot, 'x');
  writeFileSync(clip, 'x');
  expect(await chat.upload('C1', null, [shot], '**hi** [x](https://x.io)', true)).toBeNull();
  expect(bot.uploads.at(-1)?.['initial_comment']).toBe('*hi* <https://x.io|x>'); // Markdown -> mrkdwn
  expect(await chat.upload('C1', '1.0', [clip], null, true)).toBeNull();
  expect(calls).toEqual([]);
  expect(await chat.upload('C1', null, [clip], null, true)).toBeNull();
  expect(calls.length).toBeGreaterThan(1); // asked again until Slack says or it gives up
});

test("updateCaption rewrites the comment of a file's message", async () => {
  await chat.updateCaption('C1', '3.0', '**New** text');
  expect(bot.updates.at(-1)).toEqual({ channel: 'C1', ts: '3.0', text: '*New* text' });
});

const TEAM: Json[] = [
  { id: 'U_RILEY', real_name: 'Riley Stone', profile: { display_name: 'rileys' } },
  { id: 'U_RILEYS', real_name: 'Rileyann Shaw', profile: {} },
  { id: 'U_SARA1', real_name: 'Sara Ali', profile: {} },
  { id: 'U_SARA2', real_name: 'Sara Omar', profile: {} },
  { id: 'U_NOURA', real_name: 'نورة الحربي', profile: {} },
  { id: 'U_HERE', real_name: 'Here', profile: { display_name: 'channel' } },
];

async function team(): Promise<void> {
  spyOn(bot.users, 'list').mockResolvedValue({ ok: true, members: TEAM });
  await s().refreshPeople();
}

test.each([
  ['@Riley Stone, do you have it?', '<@U_RILEY>, do you have it?'], // full name, comma after
  ['ask @rileys please', 'ask <@U_RILEY> please'], // display name, any case
  ['thanks @Riley.', 'thanks <@U_RILEY>.'], // unique first name, full stop after
  ['@Rileyann Shaw and @Riley Stone', '<@U_RILEYS> and <@U_RILEY>'], // longest match, not "@Riley" + "ann Shaw"
  ['@Sara can you check?', '@Sara can you check?'], // two Saras: ambiguous, left as text
  ['@Sara Omar can you check?', '<@U_SARA2> can you check?'],
  ['مرحبا @نورة الحربي، شكرا', 'مرحبا <@U_NOURA>، شكرا'], // Arabic name
  ['@نورة?', '<@U_NOURA>?'], // Arabic first name
  ['run `@Riley Stone` and\n```\n@Riley\n```', 'run `@Riley Stone` and\n```\n@Riley\n```'], // code
  ['mail ali@rileys.com or https://x.com/@rileys', 'mail ali@rileys.com or https://x.com/@rileys'], // email and URL
  ['<@U_RILEY> and <!here>', '<@U_RILEY> and <!here>'], // already Slack tokens
  ['@here @channel @everyone', '@here @channel @everyone'], // never a broadcast, even a member named so
  ['@Rileyx and @Nobody', '@Rileyx and @Nobody'], // no member by that name
])('a plain @name becomes a real mention on Slack: %s', async (said, sent) => {
  await team();
  expect(s().tagNames(said)).toBe(sent);
});

test('every Slack send tags names, and other apps do not', async () => {
  await team();
  await chat.post('C1', null, 'hi @Riley Stone', { md: '@Riley Stone, do you?', note: 'for @rileys' });
  const m = bot.messages.at(-1) as Json;
  const blocks = m['blocks'] as Json[];
  expect(m['text']).toBe('hi <@U_RILEY>');
  expect(blocks[0]?.['text']).toBe('<@U_RILEY>, do you?');
  expect((blocks[1]?.['elements'] as Json[] | undefined)?.[0]?.['text']).toBe('for <@U_RILEY>');
  await chat.update('C1', '1.0', '@Riley Stone', { md: '@Riley Stone' });
  expect((bot.updates.at(-1)?.['blocks'] as Json[] | undefined)?.[0]?.['text']).toBe('<@U_RILEY>');
  await chat.updateCaption('C1', '3.0', 'see @Riley Stone');
  expect(bot.updates.at(-1)?.['text']).toBe('see <@U_RILEY>');
  const file = join(COMPANION_DIR, 'a.png');
  writeFileSync(file, 'x');
  await chat.upload('C1', null, [file], 'for @Riley Stone');
  expect(bot.uploads.at(-1)?.['initial_comment']).toBe('for <@U_RILEY>');
  expect('tagNames' in TelegramTransport.prototype).toBe(false); // their own mention formats
  expect('tagNames' in WhatsappTransport.prototype).toBe(false);
});

// --- people, places and the connection ----------------------------------------------------------------------------

test('people and places helpers', async () => {
  expect(chat.mention('U1')).toBe('<@U1>');
  expect(chat.channelRef('C1')).toBe('<#C1>');
  expect([chat.isDm('D1'), chat.isDm('C1')]).toEqual([true, false]);
  expect(await chat.threadFor('C1', '5.0', 'title')).toBe('5.0');
  expect(await chat.openDm('U_ALI')).toBe('D_U_ALI');
  expect(chat.dmOwner()).toBe('D_OWNER');
  expect(chat.permalink('C1', '1.0')).toBe('https://x.slack.com/archives/C1/p10');
  expect(chat.findUser('Ali Example')).toEqual(['U_ALI', '']);
});

test('a message link of this workspace names its channel, its ts and its thread', () => {
  const base = 'https://x.slack.com/archives/C1';
  expect(chat.messageAt(`${base}/p1700000001000100`)).toEqual(['C1', '1700000001.000100', '1700000001.000100']);
  expect(chat.messageAt(`${base}/p1700000002000200?thread_ts=1700000001.000100&cid=C1`)).toEqual([
    'C1',
    '1700000002.000200',
    '1700000001.000100',
  ]);
  expect(chat.messageAt(` <${base}/p1700000001000100|that message> `)).toEqual([
    'C1',
    '1700000001.000100',
    '1700000001.000100',
  ]);
  expect(chat.messageAt(chat.permalink('C1', '1700000001.000100'))?.[1]).toBe('1700000001.000100');
});

test('a link that is no message of this workspace names nothing', () => {
  for (const text of [
    'https://other.slack.com/archives/C1/p1700000001000100',
    'https://x.slack.com/archives/C1',
    'https://t.me/c/1/2',
    'https://x.slack.com/archives/C1/p1700000001000100/more',
    '1700000001.000100',
    '',
  ])
    expect(chat.messageAt(text)).toBeNull();
  expect(TelegramTransport.prototype.messageAt()).toBeNull();
  expect(WhatsappTransport.prototype.messageAt()).toBeNull();
});

test('connect learns the workspace, and checkSetup names missing scopes', async () => {
  const granted = (await import('@agentlab/platform/chat/slack/transport'))
    .wantedScopes('bot')
    .filter((x) => x !== 'im:read');
  spyOn(bot.auth, 'test').mockResolvedValue({
    ok: true,
    user_id: 'BCOMPANION',
    url: 'https://x.slack.com/',
    response_metadata: { scopes: granted.join(',') },
  });
  spyOn(user.auth, 'test').mockResolvedValue({ ok: true, url: 'https://x.slack.com/' });
  expect(await chat.connect()).toBe('https://x.slack.com/');
  expect(chat.workspace()).toBe('https://x.slack.com/');
  expect(chat.link('C1', '10.5')).toBe('https://x.slack.com/archives/C1/p105');
  const problems = await chat.checkSetup(); // the user token's auth.test has no scope header: unknown, not missing
  expect(problems).toHaveLength(1);
  const [problem, fix] = problems[0] ?? ['', ''];
  expect(problem).toBe('The Slack app is missing bot scopes: im:read');
  expect(fix.startsWith('Add them under OAuth')).toBe(true);
});

function beat(): Json {
  return JSON.parse(readFileSync(join(COMPANION_DIR, 'heartbeat.json'), 'utf8')) as Json;
}

test('the heartbeat names the chat app', async () => {
  await publish.now();
  expect(beat()['app']).toBe('slack');
  expect(beat()['connected']).toBe(false);
});

test('the heartbeat has every key the hub reads', async () => {
  await publish.now();
  expect(new Set(Object.keys(beat()))).toEqual(
    new Set([
      'name',
      'agent',
      'at',
      'since',
      'connected',
      'app',
      'apps',
      'connections',
      'mode',
      'workspace',
      'channels',
      'people',
      'zone',
      'github',
      'agent_up',
    ]),
  );
  expect(new Set(Object.keys(beat()['github'] as Json))).toEqual(
    new Set(['ready', 'bot', 'accounts', 'at', 'error', 'people', 'repos']),
  );
});

// --- capabilities, and Slack exactly as before the seam -----------------------------------------------------------

test('without the owner token, the owner-acting branches are skipped', async () => {
  const t = s() as unknown as { ACTS_AS_OWNER: boolean };
  const was = t.ACTS_AS_OWNER;
  Object.defineProperty(t, 'ACTS_AS_OWNER', { value: false, configurable: true });
  const seen: string[] = [];
  for (const name of ['notice', 'taggedInDm', 'taggedInThread', 'guestTagged'] as const) {
    spyOn(requests, name).mockImplementation(() => {
      seen.push(name);
      return Promise.resolve();
    });
  }
  const started: string[] = [];
  spyOn(tasks, 'start').mockImplementation((_c, _t, _ts, text) => {
    started.push(text);
    return Promise.resolve();
  });
  try {
    await receive(route, { channel: 'C9', ts: '1.1', user: 'U_ALEX', text: 'lunch?' }); // not for the bot: no notice()
    await receive(route, { channel: 'D_OWNER', ts: '2.1', user: OWNER, text: 'check the queue' });
  } finally {
    Object.defineProperty(t, 'ACTS_AS_OWNER', { value: was, configurable: true });
  }
  expect(seen).toEqual([]);
  expect(started).toEqual(['check the queue']);
});

test('channels are clickable references on Slack', () => {
  expect(posts.where({ channel: 'C1' }, true)).toBe('<#C1>');
  expect(posts.where({ channel: 'C_RANDOM' })).toBe('#random'); // a name from the channel list
  expect(posts.where({ channel: 'C1', to: ['U_ALI'] }, true)).toBe('<@U_ALI> by DM');
  expect(posts.previewMd({ channel: 'C1', text: 'hi' }).startsWith('**To <#C1>:**')).toBe(true);
  const [, problem] = posts.parse({ channel: 'C_ELSEWHERE', text: 'x' });
  expect(problem.startsWith('I am not in <#C_ELSEWHERE>. Invite me there with `/invite @Leafy`')).toBe(true);
});

test('other transports name channels in plain text', () => {
  // Telegram's own channelRef (plain text) over a made-up channel list
  const other = Object.assign(Object.create(TelegramTransport.prototype) as Transport, {
    channelName: (c: string) => (c === '-1' ? 'Team chat' : ''),
  });
  chat.use('telegram', other);
  try {
    expect(chat.channelRef('-1')).toBe('#Team chat');
    expect(chat.channelRef('-2')).toBe('#-2');
    expect(chat.slackTransport('-1')).toBeUndefined();
    expect(chat.slackTransport('C1')).toBe(s());
    spyOn(chat, 'channels').mockReturnValue([{ id: '-1', name: 'Team', member: false }]);
    const [, problem] = posts.parse({ channel: '-1', text: 'x' });
    expect(problem.startsWith('I am not in #Team chat. Add me to that group')).toBe(true);
    expect(problem).not.toContain('/invite');
  } finally {
    noTelegram();
  }
});

test('an ask names its channel as a link', async () => {
  t3Quiet();
  spyOn(t3, 'startThread').mockResolvedValue(['T_ASK', '']);
  await asks.take('hub-a', { type: 'task', text: 'Announce it', channel: 'C_TECH', review: true });
  await settled();
  expect(String((bot.messages[0]?.['blocks'] as Json[] | undefined)?.[0]?.['text'])).toContain('for <#C_TECH>');
});

test('draft messages link the channel and keep the hint under the buttons', async () => {
  const [head, foot, buttons] = drafts.choices('k', 2, { status: 'pending' });
  expect(head).toBe('**Draft for <#C_UPDATES>** · revision 2');
  expect(
    await chat.post('D_OWNER', null, 'Post or discard', { md: head, note: foot, buttons, noteBelow: true }),
  ).toBeTruthy();
  expect((bot.messages.at(-1)?.['blocks'] as Json[] | undefined)?.map((b) => b['type'])).toEqual([
    'markdown',
    'actions',
    'context',
  ]);
});

test('the agent is told the whole thread only where the app gives it', () => {
  const base = { ask: 'x', owner: 'Sam', lines: ['l'], files: [], folder: 'f', channels: [], openPolls: [] };
  const inThread = (channel: string): briefs.Conversation =>
    briefs.conversationOf(channel, '5.1', { thread: true, msgs: [] });
  expect(briefs.task({ ...base, conversation: inThread('C1') })).toContain(
    'The whole thread (use your Slack tools only if you need more)',
  );
  chat.use('telegram', {
    HISTORY: false,
    APP: 'Telegram',
    isGuest: () => false,
    guestPrivate: () => false,
    isDm: () => false,
    contextKind: () => 'group',
    nameForAgent: (uid: string) => uid,
    channelName: () => '',
  } as unknown as Transport);
  try {
    const got = briefs.task({ ...base, conversation: inThread('-1') });
    expect(got).toContain('as far as I have seen it');
    expect(got).not.toContain('whole thread');
    expect(got).not.toContain('Slack');
  } finally {
    noTelegram();
  }
});

function noTelegram(): void {
  chat.unuse('telegram');
}

// --- files --------------------------------------------------------------------------------------------------------

function pasted(id: string, name = 'image.png'): Json {
  return { id, name, url_private: `https://files.example.com/${id}` };
}

function serveBytes(): void {
  spyOn(globalThis, 'fetch').mockImplementation(((url: string) =>
    Promise.resolve(
      new Response(`bytes of ${url.split('/').pop()}`, { headers: { 'content-type': 'image/png' } }),
    )) as unknown as typeof fetch);
}

test('two files of one name in a thread are both kept, the second with a suffix', async () => {
  serveBytes();
  const msg = s().threadMessage({
    ts: '1.0',
    user: 'U_ALEX',
    text: 'two shots',
    files: [pasted('F1'), pasted('F2')],
  });
  const [lines, paths] = await chat.transcript([msg], 'same-name');
  expect(paths).toEqual([`${AGENT_FILES}/same-name/image.png`, `${AGENT_FILES}/same-name/image_2.png`]);
  expect(lines.at(-1)).toBe('    attached: image.png, image_2.png');
  expect(readFileSync(join(FILES, 'same-name', 'image.png'), 'utf8')).toBe('bytes of F1');
  expect(readFileSync(join(FILES, 'same-name', 'image_2.png'), 'utf8')).toBe('bytes of F2');
});

test('same-named files of two messages in one transcript stay apart', async () => {
  serveBytes();
  const first = s().threadMessage({ ts: '1.0', user: 'U_ALEX', text: 'a', files: [pasted('F1')] });
  const second = s().threadMessage({ ts: '2.0', user: 'U_ALEX', text: 'b', files: [pasted('F2')] });
  const [, paths] = await chat.transcript([first, second], 'two-messages');
  expect(paths).toEqual([`${AGENT_FILES}/two-messages/image.png`, `${AGENT_FILES}/two-messages/image_2.png`]);
});

test('a file fetched again keeps its copy, not a new one', async () => {
  serveBytes();
  const [first] = await s().fetchFile(pasted('F1'), 'again');
  const [again] = await s().fetchFile(pasted('F1'), 'again');
  const [other] = await s().fetchFile(pasted('F2'), 'again');
  expect([basename(first), basename(again), basename(other)]).toEqual(['image.png', 'image.png', 'image_2.png']);
});
