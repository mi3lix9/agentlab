// The requests channel on Discord: a server channel set as the requests channel on the hub. Anyone in it can tag the bot
// with an ask; each ask comes to the owner as a card (a message of their own DM) to approve or decline.
import {
  SERVER,
  agent,
  api,
  body,
  dc,
  dmOf,
  fresh,
  got as present,
  ownerDm,
  press,
  say,
  sent,
  setSettings,
  type AgentLog,
} from './harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import * as inbox from '#backend/src/features/cases/utils/inbox.ts';
import { state, type Ask, type Message } from '#backend/src/features/tasks/index.ts';
import { BOT_ID, FRIEND, GENERAL, STRANGER } from '@agentlab/platform/chat/discord/fake';

const BOT = `<@${BOT_ID}>`;
const ALEX = `discord:${FRIEND.id}`;
const raw = (id: string): string => id.replace(/^discord:/, '');
const got: Message[] = []; // every message the transport hands on, for the test of its shape
dc.onMessage((m) => {
  got.push(m);
});

let t3: AgentLog;

beforeEach(async () => {
  await fresh();
  t3 = agent();
  got.length = 0;
  setSettings({ mode: 'tag', requests_channel: SERVER });
});

function onlyAsk(): Ask {
  const asks = Object.values(state.inbox ?? {});
  expect(asks.length).toBe(1);
  return present(asks[0], 'ask');
}

function firstKey(): string {
  return Object.keys(state.inbox ?? {})[0] ?? '';
}

function labels(channel: string, id: string): string[] {
  const rows =
    (api.in(channel).find((m) => m['id'] === id)?.['components'] as
      { components: { label: string }[] }[] | undefined) ?? [];
  return rows.flatMap((r) => r.components.map((b) => b.label));
}

test('a tagged ask in the channel comes to the owner as a card with approve and decline', async () => {
  const mid = await say(`${BOT} please make the logo bigger`, { channel: SERVER, by: FRIEND });
  const ask = onlyAsk();
  expect([ask.ch, ask.ts, ask.user, ask.status]).toEqual([SERVER, mid, ALEX, 'pending']);
  // the card is a message in the owner's DM (a reply chain of its own); its buttons are on its head message
  expect(ask.card).toBeTruthy();
  const dm = raw(ownerDm());
  const card = api.in(dm).find((m) => m['id'] === ask.card);
  expect(labels(dm, String(ask.card))).toEqual(['Approve', 'Decline']);
  expect(String(card?.['content'])).toContain('Alex');
  expect(String(card?.['content'])).toContain('logo bigger');
  expect(String(card?.['content'])).toContain(`<#${GENERAL}>`);
  expect(api.of('POST', /threads$/)).toEqual([]); // nothing but the ask itself: the colleague is not given a thread yet
  // the colleague is told in the channel that it waits for the owner, in a reply to their message
  const ack = sent(GENERAL).at(-1)?.[1];
  expect(ack?.['message_reference']).toEqual({ message_id: mid, fail_if_not_exists: false });
  expect(body(ack)).toContain('for approval');
  expect(body(ack)).toContain('Sent to Sam for approval');
  expect(t3.started).toEqual([]); // nothing runs before the owner says so
});

test('approving runs it as their task in the channel and the card shows it', async () => {
  const mid = await say(`${BOT} please make the logo bigger`, { channel: SERVER, by: FRIEND });
  const head = String(onlyAsk().card);
  api.calls = [];
  await press(`inbox_approve|${firstKey()}`, raw(ownerDm()), head);
  expect(onlyAsk().status).toBe('approved');
  const tasks = Object.values(state.tasks);
  expect(tasks.length).toBe(1);
  expect([tasks[0]?.channel, tasks[0]?.thread_ts]).toEqual([SERVER, mid]);
  expect(tasks[0]?.party).toEqual({ kind: 'colleague', user: ALEX });
  expect(t3.started[0]?.[2]).toContain('logo bigger');
  expect(sent(GENERAL).some(([, b]) => body(b).includes('approved this'))).toBe(true);
  const edits = api.of('PATCH').filter(([, r]) => r.includes(raw(ownerDm())));
  expect(body(edits.at(0)?.[2])).toContain('is working on it'); // the card says where the ask stands now
});

test('declining tells them and runs nothing', async () => {
  const mid = await say(`${BOT} give me admin`, { channel: SERVER, by: FRIEND });
  api.calls = [];
  await inbox.decide(firstKey(), false);
  expect(onlyAsk().status).toBe('declined');
  expect(t3.started).toEqual([]);
  const out = sent(GENERAL).map(([, b]) => b);
  expect(body(out.at(-1))).toContain('declined');
  expect(out.at(-1)?.['message_reference']).toEqual({ message_id: mid, fail_if_not_exists: false });
});

test('the owner replying under the card is passed on to the colleague', async () => {
  const mid = await say(`${BOT} please make the logo bigger`, { channel: SERVER, by: FRIEND });
  const head = String(onlyAsk().card);
  api.calls = [];
  await say('which logo, the app or the site?', { reply: head });
  const relayed = sent(GENERAL);
  expect(relayed.length).toBe(1);
  expect(body(relayed[0]?.[1])).toContain('which logo');
  expect(relayed[0]?.[1]['message_reference']).toEqual({ message_id: mid, fail_if_not_exists: false });
  expect(t3.started).toEqual([]);
});

test('untagged talk in the requests channel is left alone and never refused', async () => {
  await say('lunch anyone?', { channel: SERVER, by: FRIEND });
  await say('lunch anyone?', { channel: SERVER, by: STRANGER });
  expect(Object.keys(state.inbox ?? {})).toEqual([]);
  expect(sent()).toEqual([]);
  expect(t3.started).toEqual([]);
});

test('anyone in the channel may ask, but a DM stranger is still refused once', async () => {
  await say(`${BOT} any news?`, { channel: SERVER, by: STRANGER }); // the server members may ask
  expect(Object.keys(state.inbox ?? {}).length).toBe(1);
  api.calls = [];
  await say('hello?', { channel: dmOf(STRANGER), by: STRANGER });
  await say('hello again', { channel: dmOf(STRANGER), by: STRANGER });
  const out = sent(raw(dmOf(STRANGER)));
  expect(out.length).toBe(1);
  const refusal = out[0]?.[1];
  expect(body(refusal)).toContain('private assistant');
  expect(body(refusal)).not.toContain('Sam');
});

test('the message object a channel ask arrives as', async () => {
  await say(`${BOT} hello`, { channel: SERVER, by: FRIEND });
  const m = got.at(-1);
  expect([m?.channel, m?.thread, m?.user, m?.text, m?.mentioned, m?.dm]).toEqual([
    SERVER,
    null,
    ALEX,
    'hello',
    true,
    false,
  ]);
  expect(m?.native).toBeNull();
  expect(m?.raw_text).toBe(`${BOT} hello`);
  expect(m?.ts).toMatch(/^\d{18,19}$/);
});
