// Text cut and quoted as the Python companion did: lengths in characters (an emoji is one, never cut in half) and
// lines as str.splitlines() reads them. A differential run of these against the Python functions found the cases.
import { expect, test } from 'bun:test';
import { caption, pieces } from '@agentlab/platform/chat/whatsapp/format';
import { truncate } from '@agentlab/platform/chat/telegram/format';
import { chars, firstSentence, mins, quote, split, toSlack } from '@agentlab/platform/chat/text';

const SMILE = String.fromCodePoint(0x1f600);
const whole = (s: string): boolean => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

test('a duration in ms is seconds under 90 s and minutes from there', () => {
  expect(mins(300)).toBe('1 s');
  expect(mins(68_000)).toBe('68 s');
  expect(mins(89_000)).toBe('89 s');
  expect(mins(90_000)).toBe('2 min');
  expect(mins(5 * 60_000)).toBe('5 min');
});

test('a quote has no empty line after a final line break', () => {
  expect(quote('one\ntwo\n\n')).toBe('> one\n> two\n> ');
  expect(quote('one\r\ntwo\rthree')).toBe('> one\n> two\n> three');
  expect(quote('')).toBe('> ');
});

test('an emoji counts as one character and is never cut in half', () => {
  const text = `${SMILE.repeat(150)} done.`;
  expect(firstSentence(text, 100)).toBe(`${SMILE.repeat(99)}…`);
  expect(chars(firstSentence(text, 100))).toBe(100);
  const long = SMILE.repeat(5000);
  for (const piece of split(long, 300)) {
    expect(chars(piece)).toBeLessThanOrEqual(300);
    expect(whole(piece)).toBe(true);
  }
  expect(whole(truncate(long, 100))).toBe(true);
  expect(whole(toSlack(long, 201))).toBe(true);
  expect(toSlack(SMILE.repeat(200), 200)).toBe(SMILE.repeat(200)); // 400 UTF-16 units, 200 characters
  expect(caption(SMILE.repeat(1000))).toBe(SMILE.repeat(1000));
  expect(pieces(SMILE.repeat(4000))).toEqual([SMILE.repeat(4000)]);
});
