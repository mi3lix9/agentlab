// A sent message as a line of the activity feed.
import { expect, test } from 'bun:test';
import { sentEvent } from '#backend/src/features/companions/utils/companion-db.ts';

const MESSAGE: Parameters<typeof sentEvent>[0] = {
  id: 1,
  at: 1,
  source: 'notice',
  task: null,
  to: 'a thread',
  title: '#7 is in production.',
  text: '#7 is in production.',
  files: [],
  link: '',
  ok: false,
  channel: 'D_OTHERS',
  ts: null,
  thread: null,
  why: 'channel_not_found',
};
const detail = (m: Partial<typeof MESSAGE>) => sentEvent({ ...MESSAGE, ...m }).detail;

test('a message that did not go says why in words, never its title again', () => {
  expect(detail({})).toBe('the companion isn’t in that chat');
  expect(detail({ why: 'An API error occurred: is_archived' })).toBe('that chat is archived');
  expect(detail({ why: 'msg_too_long' })).toBe('msg_too_long');
});

test('one that went says what its title doesn’t', () => {
  expect(detail({ ok: true, why: '' })).toBe('');
  expect(detail({ ok: true, why: '', text: 'The rest of it.' })).toBe('The rest of it.');
});
