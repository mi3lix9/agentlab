// The notice of a watch that goes on: what it waits for, short enough to read in a chat.
import { expect, test } from 'bun:test';
import { extendTold } from '#backend/src/features/watches/utils/prompts.ts';

test('one claim is named in the sentence', () => {
  expect(extendTold([], [], ['stops the timeouts'])).toEqual({
    why: 'waiting for traffic on "stops the timeouts"',
    list: '',
  });
});

test('several are a count, with a list under it', () => {
  expect(extendTold([], [], ['staff can move a batch', 'old links end'])).toEqual({
    why: 'waiting for traffic on 2 claims',
    list: '\n- staff can move a batch\n- old links end',
  });
});

test('unsure ones are marked among those waiting for traffic, and a pull request waited for is named', () => {
  const { why, list } = extendTold(['a'], [{ number: 7, state: 'merged' }], ['b']);
  expect(why).toBe(
    'still unsure about 1 claim; waiting for traffic on 1 claim; waiting for a release that includes #7',
  );
  expect(list).toBe('\n- a (still unsure)\n- b');
});

test('a long list is cut, and a claim brings no link into the chat', () => {
  const { list } = extendTold([], [], ['see https://example.com/x', ...Array.from({ length: 8 }, (_, i) => `c${i}`)]);
  expect(list).toContain('- and 6 more');
  expect(list).not.toContain('https://');
});
