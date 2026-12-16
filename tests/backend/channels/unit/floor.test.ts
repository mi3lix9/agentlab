// The safety floor: paused channels send nothing, WhatsApp writes only where it was contacted (or the self chat), and
// every app is capped per minute and on conversations it opens.
import { expect, test } from 'bun:test';
import type { ChatApp } from '@agentlab/core/chat-apps';
import type { ChannelState, Send } from '@agentlab/core/channels';
import {
  CONTACT_WINDOW_MS,
  Floor,
  HOLD_MAX_MS,
  NEW_PER_HOUR,
  OPENED_MS,
  PER_MINUTE,
  RATE_REFUSAL,
  type FloorInput,
} from '#backend/src/features/channels/utils/floor.ts';

const NOW = 1_800_000_000_000;
const SELF = '966500000001@s.whatsapp.net';

function post(conversation: string): Send {
  return { op: 'post', conversation, thread: null, text: 'hi' };
}

function input(
  app: ChatApp,
  send: Send,
  opts: { state?: ChannelState; heard?: Record<string, number>; opened?: Record<string, number> } = {},
): FloorInput {
  const heard = opts.heard ?? {};
  const opened = opts.opened ?? {};
  return {
    app,
    state: opts.state ?? 'live',
    own: [SELF, 'D_OWNER'],
    send,
    contacted: (c, since) => (heard[c] ?? -1) >= since,
    opened: (c, since) => (opened[c] ?? -1) >= since,
  };
}

test('a paused or removed channel sends nothing, whatever the app', () => {
  for (const state of ['paused', 'removing', 'removed'] as const) {
    expect(new Floor().check(input('slack', post('D_OWNER'), { state }), NOW)).toContain(state);
  }
});

test('WhatsApp: the self chat always, another chat only within a day of it writing', () => {
  const floor = new Floor();
  expect(floor.check(input('whatsapp', post(SELF)), NOW)).toBe('');
  expect(floor.check(input('whatsapp', post('friend@s.whatsapp.net')), NOW)).toContain('only in a chat that wrote');
  const heard = { 'friend@s.whatsapp.net': NOW - 60_000 };
  expect(floor.check(input('whatsapp', post('friend@s.whatsapp.net'), { heard }), NOW)).toBe('');
  const old = { 'friend@s.whatsapp.net': NOW - CONTACT_WINDOW_MS - 1 };
  expect(floor.check(input('whatsapp', post('friend@s.whatsapp.net'), { heard: old }), NOW)).not.toBe('');
});

test("WhatsApp: a chat opened for the owner's message takes it, for a few minutes, and counts as a new conversation", () => {
  const floor = new Floor();
  const friend = 'friend@s.whatsapp.net';
  const opened = { [friend]: NOW - 60_000 };
  expect(floor.check(input('whatsapp', post(friend), { opened }), NOW)).toBe('');
  const stale = { [friend]: NOW - OPENED_MS - 1 };
  expect(floor.check(input('whatsapp', post(friend), { opened: stale }), NOW)).toContain('only in a chat that wrote');
  const capped = new Floor();
  for (let i = 0; i < NEW_PER_HOUR; i++) {
    const who = `p${i}@s.whatsapp.net`;
    expect(capped.check(input('whatsapp', post(who), { opened: { [who]: NOW } }), NOW)).toBe('');
  }
  const more = 'p9@s.whatsapp.net';
  expect(capped.check(input('whatsapp', post(more), { opened: { [more]: NOW } }), NOW)).toContain('new conversations');
});

test('WhatsApp: reacting or editing in a chat that never wrote is refused too', () => {
  const react: Send = { op: 'react', conversation: 'friend@s.whatsapp.net', ts: '1', emoji: '👀' };
  expect(new Floor().check(input('whatsapp', react), NOW)).not.toBe('');
});

test('at most PER_MINUTE new messages a minute per channel, then room again a minute later', () => {
  const floor = new Floor();
  for (let i = 0; i < PER_MINUTE; i++) expect(floor.check(input('slack', post('D_OWNER')), NOW)).toBe('');
  expect(floor.check(input('slack', post('D_OWNER')), NOW)).toContain('a minute');
  expect(floor.check(input('slack', post('D_OWNER')), NOW + 61_000)).toBe('');
});

test("edits and reactions don't count towards it (a thinking line is edited every few seconds)", () => {
  const floor = new Floor();
  const edit: Send = { op: 'update', conversation: 'D_OWNER', ts: '1.0', text: 'thinking' };
  for (let i = 0; i < PER_MINUTE * 3; i++) expect(floor.check(input('slack', edit), NOW)).toBe('');
  for (let i = 0; i < PER_MINUTE; i++) expect(floor.check(input('slack', post('D_OWNER')), NOW)).toBe('');
});

test('bookkeeping that writes nothing passes, but not on a paused channel', () => {
  const keep: Send = { op: 'keep', conversation: 'C_NEVER', thread: '1.0' };
  expect(new Floor().check(input('whatsapp', keep), NOW)).toBe('');
  expect(new Floor().check(input('whatsapp', keep, { state: 'paused' }), NOW)).toContain('paused');
});

test('never bulk: at most NEW_PER_HOUR conversations an hour that did not write first', () => {
  const floor = new Floor();
  for (let i = 0; i < NEW_PER_HOUR; i++) expect(floor.check(input('slack', post(`C_${i}`)), NOW + i * 1000)).toBe('');
  expect(floor.check(input('slack', post('C_MORE')), NOW + 10_000)).toContain('new conversations');
  // where someone wrote, and the owner's own chats, don't count
  expect(floor.check(input('slack', post('C_HEARD'), { heard: { C_HEARD: NOW } }), NOW + 11_000)).toBe('');
  expect(floor.check(input('slack', post('D_OWNER')), NOW + 12_000)).toBe('');
  expect(floor.check(input('slack', post('C_MORE')), NOW + 3_601_000)).toBe('');
});

function fillMinute(floor: Floor): void {
  for (let i = 0; i < PER_MINUTE; i++) expect(floor.check(input('slack', post('D_OWNER')), NOW)).toBe('');
}

test('a send over the minute is given a turn, in the order asked, PER_MINUTE to each minute after', () => {
  const floor = new Floor();
  fillMinute(floor);
  const turns: (number | null)[] = [];
  for (let i = 0; i <= PER_MINUTE; i++) {
    expect(floor.check(input('slack', post('D_OWNER')), NOW)).toBe(RATE_REFUSAL);
    turns.push(floor.hold(NOW));
  }
  expect(turns.slice(0, PER_MINUTE)).toEqual(Array.from({ length: PER_MINUTE }, () => NOW + 60_000));
  expect(turns[PER_MINUTE]).toBe(NOW + 120_000);
});

test('a send made while a turn is held waits behind it, never ahead', () => {
  const floor = new Floor();
  fillMinute(floor);
  expect(floor.hold(NOW)).toBe(NOW + 60_000);
  expect(floor.check(input('slack', post('D_OWNER')), NOW + 59_000)).toBe(RATE_REFUSAL);
  expect(floor.hold(NOW + 59_000)).toBe(NOW + 60_000);
  expect(floor.check(input('slack', post('D_OWNER')), NOW + 59_999)).toBe(RATE_REFUSAL);
});

test("a held send's turn counts once: it goes through when its turn comes, and the minute still has room for the rest", () => {
  const floor = new Floor();
  fillMinute(floor);
  const turn = floor.hold(NOW) ?? 0;
  expect(floor.check(input('slack', post('D_OWNER')), turn, true)).toBe('');
  for (let i = 0; i < PER_MINUTE - 1; i++) expect(floor.check(input('slack', post('D_OWNER')), turn + 1)).toBe('');
  expect(floor.check(input('slack', post('D_OWNER')), turn + 1)).toBe(RATE_REFUSAL);
});

test('a turn more than HOLD_MAX_MS away is not given', () => {
  const floor = new Floor();
  fillMinute(floor);
  let last: number | null = 0;
  let held = 0;
  while ((last = floor.hold(NOW)) !== null) held++;
  expect(last).toBeNull();
  expect(held).toBe((PER_MINUTE * HOLD_MAX_MS) / 60_000);
});

test('a new conversation over its hourly cap is refused as that, never held, even with the minute full', () => {
  const floor = new Floor();
  for (let i = 0; i < NEW_PER_HOUR; i++) expect(floor.check(input('slack', post(`C_${i}`)), NOW)).toBe('');
  for (let i = NEW_PER_HOUR; i < PER_MINUTE; i++) expect(floor.check(input('slack', post('D_OWNER')), NOW)).toBe('');
  expect(floor.check(input('slack', post('C_MORE')), NOW)).toContain('new conversations');
  // the owner's own chat is over the minute only, which a turn mends
  expect(floor.check(input('slack', post('D_OWNER')), NOW)).toBe(RATE_REFUSAL);
});
