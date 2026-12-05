// Text cut and quoted as the Python companion did: lengths in characters (an emoji is one, never cut in half) and
// lines as str.splitlines() reads them. A differential run of these against the Python functions found the cases.
import { expect, test } from 'bun:test';
import { caption, pieces } from '../src/chat/whatsapp-format.ts';
import { truncate } from '../src/chat/telegram-format.ts';
import { callsName, chars, firstSentence, quote, split, toSlack, withoutName } from '../src/text.ts';

const SMILE = String.fromCodePoint(0x1f600);
const whole = (s: string): boolean => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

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

test('a message calls the companion by name when the name opens or ends it, as a word', () => {
  for (const t of [
    'Kai, check the queue',
    'kai check it',
    'hey Kai: deploy?',
    '@kai look',
    'can you deploy, Kai?',
    'thanks, kai',
  ])
    expect(callsName(t, 'Kai')).toBe(true);
  for (const t of ["Kai's PR is broken", 'Kaiser paradox', 'ask Kai about it later', 'tell kai.', 'thanks kai', ''])
    expect(callsName(t, 'Kai')).toBe(false);
  expect(callsName('Kai, check', '')).toBe(false); // the feature is off
  expect(withoutName('hey Kai, check the queue', 'Kai')).toBe('check the queue');
  expect(withoutName('can you deploy, Kai?', 'Kai')).toBe('can you deploy, Kai?');
  expect(withoutName('Kai, check', '')).toBe('Kai, check');
});
