// The requests channel on Telegram: a group the owner added the bot to, set as the requests channel on the hub. Anyone
// in it can tag the bot with an ask; each ask comes to the owner as a card (a topic of their own chat) to approve or
// decline.
import {
  GROUP,
  OWNER,
  agent,
  api,
  body,
  feed,
  fresh,
  got as present,
  joinGroup,
  say,
  sent,
  setSettings,
  tg,
  type AgentLog,
} from './harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import * as inbox from '#backend/src/features/cases/utils/inbox.ts';
import { state, type Ask, type Json, type Message } from '#backend/src/features/tasks/index.ts';
import { callback, priv, user } from '@agentlab/platform/chat/telegram/fake';

const ALEX = user(3003, 'Alex');
const BOT = '@companion_bot';
const got: Message[] = []; // every message the transport hands on, for the test of its shape
tg.onMessage((m) => {
  got.push(m);
});

let t3: AgentLog;

beforeEach(async () => {
  await fresh();
  t3 = agent();
  got.length = 0;
  await joinGroup(GROUP);
  setSettings({ mode: 'tag', requests_channel: String(GROUP['id']) });
});

function keyboard(params: Json | undefined): Json[] {
  return (((params?.['reply_markup'] as Json | undefined)?.['inline_keyboard'] as Json[][] | undefined) ?? []).flat();
}

function onlyAsk(): Ask {
  const asks = Object.values(state.inbox ?? {});
  expect(asks.length).toBe(1);
  return present(asks[0], 'ask');
}

// The message a send replied to.
function replyTo(params: Json | undefined): unknown {
  const reply = params?.['reply_parameters'] as Json | undefined;
  return reply?.['message_id'];
}

function firstKey(): string {
  return Object.keys(state.inbox ?? {})[0] ?? '';
}

test('a tagged ask in the group comes to the owner as a card with approve and decline', async () => {
  const mid = await say(`${BOT} please make the logo bigger`, { chat: GROUP, frm: ALEX, mid: 800 });
  const ask = onlyAsk();
  expect([ask.ch, ask.ts, ask.user, ask.status]).toEqual([String(GROUP['id']), String(mid), '3003', 'pending']);
  // the card is a topic in the owner's chat; its buttons are on the head message, not on the topic's service message
  const topics = api.of('createForumTopic');
  expect(topics.length).toBe(1);
  expect([topics[0]?.['chat_id'], topics[0]?.['name']]).toEqual([Number(OWNER), '📥 Alex']);
  const cards = sent(api, Number(OWNER)).map(([, p]) => p);
  expect(ask.card).toBe('9000');
  expect(cards.every((p) => p['message_thread_id'] === 9000)).toBe(true);
  const edited = api.of('editMessageText').findLast((p) => p['chat_id'] === Number(OWNER));
  expect(keyboard(edited).map((b) => b['text'])).toEqual(['Approve', 'Decline']);
  expect(edited?.['message_id']).not.toBe(9000); // the head message, never the topic's own id
  expect(body(edited)).toContain('Alex');
  expect(body(edited)).toContain('logo bigger');
  expect(body(edited)).toContain('Team');
  // the colleague is told in the group that it waits for the owner, in a reply to their message
  const ack = sent(api, GROUP.id).at(-1)?.[1];
  expect(replyTo(ack)).toBe(mid);
  expect(body(ack)).toContain('for approval');
  expect(body(ack)).toContain('Sam');
  expect(t3.started).toEqual([]); // nothing runs before the owner says so
});

test('approving runs it as their task in the group and the card shows it', async () => {
  const mid = await say(`${BOT} please make the logo bigger`, { chat: GROUP, frm: ALEX, mid: 800 });
  const head = onlyAsk().card;
  api.calls = [];
  await feed(callback(`inbox_approve|${firstKey()}`, { mid: 9501, chat: priv(), thread: Number(head) }));
  expect(onlyAsk().status).toBe('approved');
  const tasks = Object.values(state.tasks);
  expect(tasks.length).toBe(1);
  expect([tasks[0]?.channel, tasks[0]?.thread_ts]).toEqual([String(GROUP['id']), String(mid)]);
  expect(tasks[0]?.party).toEqual({ kind: 'colleague', user: '3003' });
  expect(t3.started[0]?.[2]).toContain('logo bigger');
  expect(sent(api, GROUP.id).some(([, p]) => body(p).includes('approved this'))).toBe(true);
  expect(body(api.of('editMessageText').find((p) => p['chat_id'] === Number(OWNER)))).toContain('is working on it');
});

test('declining tells them and runs nothing', async () => {
  const mid = await say(`${BOT} give me admin`, { chat: GROUP, frm: ALEX, mid: 800 });
  api.calls = [];
  await inbox.decide(firstKey(), false);
  expect(onlyAsk().status).toBe('declined');
  expect(t3.started).toEqual([]);
  const out = sent(api, GROUP.id).map(([, p]) => p);
  expect(body(out.at(-1))).toContain('declined');
  expect(replyTo(out.at(-1))).toBe(mid);
});

test('the owner replying under the card is passed on to the colleague', async () => {
  const mid = await say(`${BOT} please make the logo bigger`, { chat: GROUP, frm: ALEX, mid: 800 });
  const head = Number(onlyAsk().card);
  api.calls = [];
  await say('which logo, the app or the site?', { message_thread_id: head });
  const relayed = sent(api, GROUP.id);
  expect(relayed.length).toBe(1);
  expect(body(relayed[0]?.[1])).toContain('which logo');
  expect(replyTo(relayed[0]?.[1])).toBe(mid);
  expect(t3.started).toEqual([]);
});

test('untagged talk in the requests group is left alone and never refused', async () => {
  await say('lunch anyone?', { chat: GROUP, frm: ALEX, mid: 801 });
  await say('lunch anyone?', { chat: GROUP, frm: user(2002, 'Mallory'), mid: 802 });
  expect(Object.keys(state.inbox ?? {})).toEqual([]);
  expect(sent(api)).toEqual([]);
  expect(t3.started).toEqual([]);
});

test('anyone in the group may ask, but a DM stranger is still refused once', async () => {
  await say(`${BOT} any news?`, { chat: GROUP, frm: user(2002, 'Mallory'), mid: 803 }); // the group's members may ask
  expect(Object.keys(state.inbox ?? {}).length).toBe(1);
  api.calls = [];
  await say('hello?', { chat: priv(2002), frm: user(2002, 'Mallory') });
  await say('hello again', { chat: priv(2002), frm: user(2002, 'Mallory') });
  const out = sent(api);
  expect(out.length).toBe(1);
  const refusal = present(out[0], 'reply')[1];
  expect(refusal['chat_id']).toBe(2002);
  expect(body(refusal)).toContain('private assistant');
  expect(body(refusal)).not.toContain('Sam');
});

test('the message object a group ask arrives as', async () => {
  await say(`${BOT} hello`, { chat: GROUP, frm: ALEX, mid: 804 });
  const m = got.at(-1);
  expect([m?.channel, m?.thread, m?.user, m?.text, m?.mentioned, m?.dm]).toEqual([
    String(GROUP['id']),
    null,
    '3003',
    'hello',
    true,
    false,
  ]);
  expect(m?.native).toBeNull();
  expect(m?.raw_text).toBe(`${BOT} hello`);
});
