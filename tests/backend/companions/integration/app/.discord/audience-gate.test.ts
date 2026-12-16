// The send layer's check of who may read a message, on Discord's real places: the owner's DM takes an owner-only message;
// another person's DM and a server channel refuse it, and an asker message goes only to that person's own DM.
import { api, dmOf, fresh, ownerDm, qualify } from './harness.ts';
import { beforeEach, expect, test } from 'bun:test';
import { messages } from '@agentlab/platform/companion/tables';
import { chat, refusal, send } from '#backend/src/features/channels/index.ts';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { FRIEND, GENERAL, STRANGER } from '@agentlab/platform/chat/discord/fake';

const SERVER = qualify(GENERAL);
const FRIEND_ID = `discord:${FRIEND.id}`;
const STRANGER_ID = `discord:${STRANGER.id}`;

beforeEach(async () => {
  await fresh();
  COMP.db.delete(messages).run();
  await chat.openDm(FRIEND_ID); // the private chat the companion opened for Alex
});

test('the places are what the chat layer says they are', () => {
  expect(chat.isDm(ownerDm())).toBe(true);
  expect(chat.isDm(dmOf(FRIEND))).toBe(true);
  expect(chat.isDm(SERVER)).toBe(false);
  expect(chat.contextKind(SERVER)).toBe('group');
});

test("an owner-only message goes to the owner's DM and is refused in another person's DM and in a channel", async () => {
  expect(await refusal({ channel: ownerDm(), thread: null, audience: 'owner' })).toBe('');
  for (const channel of [dmOf(FRIEND), SERVER]) {
    expect(await refusal({ channel, thread: null, audience: 'owner' })).toBe(
      'it is for the owner alone and this place is read by others',
    );
  }
});

test("an asker message goes to that person's own DM, never to another person's or a channel", async () => {
  const to = (channel: string, person: string) => refusal({ channel, thread: null, audience: 'asker', person });
  expect(await to(dmOf(FRIEND), FRIEND_ID)).toBe('');
  expect(await to(dmOf(FRIEND), STRANGER_ID)).not.toBe('');
  expect(await to(SERVER, FRIEND_ID)).not.toBe('');
  expect(await to(ownerDm(), FRIEND_ID)).toBe(''); // the owner reads it too
});

test('a thread message goes anywhere; send refuses an owner message to a channel: nothing posted, recorded as refused', async () => {
  expect(await refusal({ channel: SERVER, thread: null, audience: 'thread' })).toBe('');
  const ts = await send({
    source: 'reminder',
    to: 'x',
    title: 'For the owner',
    channel: SERVER,
    thread: null,
    audience: 'owner',
  });
  expect(ts).toBeNull();
  expect(api.calls.filter(([method, route]) => method === 'POST' && route.endsWith('/messages'))).toEqual([]);
  const rows = COMP.db.select().from(messages).all();
  expect(rows).toMatchObject([{ channel: SERVER, ok: false }]);
  expect(rows[0]?.why).toStartWith('refused: ');
});
