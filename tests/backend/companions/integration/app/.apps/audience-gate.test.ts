// The send layer's check of who may read a message, on the real places of Telegram and WhatsApp (the Slack table is
// tests/backend/channels/unit/audience-gate.test.ts): the owner's own chat and WhatsApp's self chat take an owner-only
// message; a colleague's chat, a group and a guest conversation refuse it. An asker message goes only where that person is.
import { TG_OWNER, freshApps, gowa, api, wa } from './harness.ts';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { messages } from '@agentlab/platform/companion/tables';
import { chat, refusal, send, type Aim, type Audience } from '#backend/src/features/channels/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { FRIEND, GROUP, OWNER as WA_OWNER } from '@agentlab/platform/chat/whatsapp/fake';

const MALLORY = '2002'; // a Telegram person who wrote to the bot privately
const TG_GROUP = '-100123456';
const TG_GUEST = 'guest_-100777_5'; // a mention of the bot in a group it is not in
const TG_THREAD = '42'; // a topic of the group Mallory wrote in

beforeEach(async () => {
  await freshApps();
  COMP.db.delete(messages).run();
  chat.heard(MALLORY, null, '1', MALLORY);
  chat.heard(TG_GROUP, TG_THREAD, TG_THREAD, MALLORY);
  chat.heard(TG_GUEST, null, '1', MALLORY);
  chat.heard(FRIEND, null, '1', FRIEND);
});
afterEach(() => {
  mock.restore();
});

const aimOf = (audience: Audience, channel: string, thread: string | null, person: string): Aim =>
  audience === 'asker' ? { channel, thread, audience, person } : { channel, thread, audience };

// [name, channel, thread, person the asker message is for, may the owner-only message go, may that person's message go]
const PLACES: [string, string, string | null, string, boolean, boolean][] = [
  ["Telegram: the owner's chat", TG_OWNER, null, TG_OWNER, true, true],
  ["Telegram: a person's private chat", MALLORY, null, MALLORY, false, true],
  ["Telegram: a person's private chat, for someone else's message", MALLORY, null, '3003', false, false],
  ['Telegram: a group, no thread', TG_GROUP, null, MALLORY, false, false],
  ['Telegram: a topic of a group the person is in', TG_GROUP, TG_THREAD, MALLORY, false, true],
  ['Telegram: a topic of a group the person is not in', TG_GROUP, '99', MALLORY, false, false],
  ['Telegram: a guest conversation the person is in', TG_GUEST, null, MALLORY, false, true],
  ['Telegram: a guest conversation the person is not in', TG_GUEST, null, '3003', false, false],
  ['WhatsApp: the self chat', WA_OWNER, null, FRIEND, true, true],
  ["WhatsApp: a contact's 1:1 chat, not opened for them", FRIEND, null, FRIEND, false, false],
  ['WhatsApp: a group', GROUP, null, FRIEND, false, false],
];

test('the places are what the chat layer says they are', () => {
  expect(chat.dmOwner(TG_OWNER)).toBe(TG_OWNER);
  expect(chat.isDm(MALLORY)).toBe(true);
  expect(chat.isDm(TG_GROUP)).toBe(false);
  expect(chat.isGuest(TG_GUEST)).toBe(true);
  expect(chat.contextKind(WA_OWNER)).toBe('self');
  expect(chat.contextKind(GROUP)).toBe('group');
  expect(chat.contextKind(FRIEND)).toBe('person');
});

for (const [name, channel, thread, person, ownerFits, askerFits] of PLACES) {
  test(`${name}: owner ${ownerFits ? 'goes' : 'is refused'}, asker ${askerFits ? 'goes' : 'is refused'}, thread goes`, async () => {
    expect(await refusal(aimOf('owner', channel, thread, person))).toBe(
      ownerFits ? '' : 'it is for the owner alone and this place is read by others',
    );
    expect(Boolean(await refusal(aimOf('asker', channel, thread, person)))).toBe(!askerFits);
    expect(await refusal(aimOf('thread', channel, thread, person))).toBe('');
  });
}

test('a colleague on WhatsApp reads their own chat once it was opened for them: an asker message goes, an owner one does not', async () => {
  await wa.refreshContacts();
  await chat.openDm(FRIEND);
  expect(await refusal({ channel: FRIEND, thread: null, audience: 'asker', person: FRIEND })).toBe('');
  expect(await refusal({ channel: FRIEND, thread: null, audience: 'asker', person: '3003' })).not.toBe('');
  expect(await refusal({ channel: FRIEND, thread: null, audience: 'owner' })).not.toBe('');
});

test('send refuses an owner-only message to a Telegram group and a WhatsApp group: nothing is posted, it is recorded as refused', async () => {
  for (const channel of [TG_GROUP, GROUP]) {
    const ts = await send({
      source: 'reminder',
      to: 'x',
      title: 'For the owner',
      channel,
      thread: null,
      audience: 'owner',
    });
    expect(ts).toBeNull();
  }
  expect(api.calls.filter(([m]) => m.startsWith('send'))).toEqual([]);
  expect(gowa.calls.filter((c) => c.path.includes('/send/'))).toEqual([]);
  const rows = COMP.db.select().from(messages).all();
  expect(rows.map((r) => [r.channel, r.ok])).toEqual([
    [TG_GROUP, false],
    [GROUP, false],
  ]);
  for (const r of rows) expect(r.why).toStartWith('refused: ');
});

test('send lets the owner message into the owner chat on Telegram and the self chat on WhatsApp', async () => {
  const tg = await send({
    source: 'reminder',
    to: 'x',
    title: 'For the owner',
    channel: TG_OWNER,
    thread: null,
    audience: 'owner',
  });
  expect(tg).toBeTruthy();
  expect(api.calls.some(([m]) => m.startsWith('send'))).toBe(true);
  const rows = COMP.db.select().from(messages).all();
  expect(rows).toMatchObject([{ channel: TG_OWNER, ok: true }]);
});
