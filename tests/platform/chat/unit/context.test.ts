// The context table: one row per kind of conversation, what every transport's lead-up and the brief's framing read.
import { expect, test } from 'bun:test';
import { DAY_MS, MINUTE_MS } from '#packages/platform/src/utils/time.ts';
import { CONTEXT, lookback, spanText } from '#packages/platform/src/chat/context.ts';
import { agentName, NO_NAME } from '#packages/platform/src/chat/limits.ts';

const PAST = 'earlier ones are past conversations, so leave them alone unless the request points to them';

test('the self chat reads the last 3 days, at most 20 messages, each its own call', () => {
  expect(CONTEXT.self).toEqual({ span: 3 * DAY_MS, read: 20, shown: 60, mergeLead: false, framing: PAST });
  expect(lookback('self')).toEqual({ span: 3 * DAY_MS, read: 20 });
  expect(spanText('self')).toBe('3 days');
});

test("the bot's own direct chat reads the last 3 days, at most 20 messages", () => {
  expect(CONTEXT.dm).toEqual({ span: 3 * DAY_MS, read: 20, shown: 60, mergeLead: false, framing: PAST });
  expect(lookback('dm')).toEqual({ span: 3 * DAY_MS, read: 20 });
  expect(spanText('dm')).toBe('3 days');
});

test("a person's chat on the owner's account reads the last 3 days and calls them the conversation it continues", () => {
  expect(CONTEXT.person.span).toBe(3 * DAY_MS);
  expect(CONTEXT.person.read).toBe(20);
  expect(CONTEXT.person.mergeLead).toBe(false);
  expect(CONTEXT.person.framing).toContain('the conversation the request continues');
  expect(spanText('person')).toBe('3 days');
});

test('a group reads the last 15 minutes, at most 12 messages, and merges the ask written before the tag', () => {
  expect(CONTEXT.group).toEqual({ span: 15 * MINUTE_MS, read: 12, shown: 60, mergeLead: true, framing: PAST });
  expect(lookback('group')).toEqual({ span: 15 * MINUTE_MS, read: 12 });
  expect(spanText('group')).toBe('15 minutes');
});

test('a thread reply reads the whole thread, up to 200 replies, and shows the last 60', () => {
  expect(CONTEXT.thread.span).toBeNull();
  expect(CONTEXT.thread.read).toBe(200);
  expect(CONTEXT.thread.shown).toBe(60);
  expect(CONTEXT.thread.framing).toBe('The whole thread');
  expect(CONTEXT.thread.unseen).toContain('as far as I have seen it');
  expect(spanText('thread')).toBe('');
});

test("a reply to the companion's own message reads what was said since its last message there, at most 15", () => {
  expect(CONTEXT['own-reply'].span).toBeNull();
  expect(CONTEXT['own-reply'].read).toBe(15);
  expect(CONTEXT['own-reply'].framing).toContain('the message of its own that the request replies to (marked)');
});

test('a name that is only a phone number, or a hidden one, reads as a contact with no saved name', () => {
  for (const name of [
    '+49 170 0000002',
    '+4917000000002',
    '(555) 010-0000',
    'a hidden number',
    '4917000000002@s.whatsapp.net',
  ]) {
    expect(agentName(name)).toBe(NO_NAME);
  }
  for (const name of ['Alex', 'Alex Rivera', 'Room 101', '']) expect(agentName(name)).toBe(name);
});

test("a reply to someone else's message looks that message up among the last 100 and marks it", () => {
  expect(CONTEXT['other-reply'].span).toBeNull();
  expect(CONTEXT['other-reply'].read).toBe(100);
  expect(CONTEXT['other-reply'].framing).toContain('the message the request replies to is marked');
});
