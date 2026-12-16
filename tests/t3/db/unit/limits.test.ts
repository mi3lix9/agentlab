import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { fromError, fromRun, parse } from '#packages/t3/src/db/limits.ts';
import { HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';

const utc = (y: number, mo: number, d: number, h: number, mi: number): number => Date.UTC(y, mo - 1, d, h, mi);
const NOW = utc(2026, 11, 16, 20, 0); // 23:00 in Riyadh (UTC+3)

// an error turn item as T3 writes it for a usage limit
function t3Error(resetAt: number): string {
  return JSON.stringify({
    type: 'error',
    title: 'Usage limit reached',
    failure: {
      class: 'usage_limit',
      message: 'Claude API rate limit reached. Try again later.',
      code: 'api_error_429',
      retryable: true,
      resetAt: new Date(resetAt).toISOString().replace('.000Z', 'Z'),
    },
  });
}

let tz: string | undefined;
beforeAll(() => {
  tz = process.env['TZ'];
  process.env['TZ'] = 'America/New_York'; // "local" is the cluster's zone: one with DST, not UTC
});
afterAll(() => {
  if (tz === undefined) delete process.env['TZ'];
  else process.env['TZ'] = tz;
});

const local = (y: number, mo: number, d: number, h: number, mi: number): number =>
  new Date(y, mo - 1, d, h, mi).getTime();

describe('usage limits are read with their reset time', () => {
  const cases: [string, number | null][] = [
    ["You've hit your 5-hour limit · resets 1:50am (Asia/Riyadh)", utc(2026, 11, 16, 22, 50)],
    ['5-hour limit reached ∙ resets 1am (UTC)', utc(2026, 11, 17, 1, 0)],
    ['Claude usage limit reached. Your limit will reset at 2pm (Europe/Berlin).', utc(2026, 11, 17, 13, 0)],
    ['Claude AI usage limit reached|1794783000', 1794783000 * SECOND_MS], // Claude writes epoch seconds
    [
      'Claude usage limit reached. This turn is paused until the 5-hour limit resets in 1h 31m.',
      NOW + HOUR_MS + 31 * MINUTE_MS,
    ],
    [
      "You've hit your usage limit. Upgrade to Pro or try again in 2 hours 5 minutes.",
      NOW + 2 * HOUR_MS + 5 * MINUTE_MS,
    ],
    ['5-hour limit reached', null],
  ];
  for (const [text, resets] of cases) {
    test(text, () => {
      expect(parse(text, NOW)).toEqual([true, resets]);
    });
  }
});

test('a time without a zone is local and a past time means tomorrow', () => {
  const now = local(2026, 11, 16, 16, 0);
  expect(parse("You've hit your usage limit. Upgrade to Pro or try again at 3:05 PM.", now)).toEqual([
    true,
    local(2026, 11, 17, 15, 5),
  ]);
  expect(parse('Usage limit reached, try again at Nov 21st, 2026 4:48 PM.', now)[1]).toBe(local(2026, 11, 21, 16, 48));
});

test('a month and day without a year that is long past means next year; a day the month lacks is no time', () => {
  const now = local(2026, 11, 16, 16, 0);
  expect(parse('Usage limit reached, try again at Jan 2nd 9:00 AM.', now)[1]).toBe(local(2027, 1, 2, 9, 0));
  expect(parse('Usage limit reached, try again at Feb 30th 9:00 AM.', now)).toEqual([true, null]);
});

test.each([
  'Selected model is at capacity. Please try a different model.',
  'exceeded retry limit, last status: 429',
  '',
])('passing errors are not usage limits: %p', (text) => {
  expect(parse(text, NOW)).toEqual([false, null]);
  expect(fromError(JSON.stringify({ failure: { class: 'provider_error', message: text } }), NOW)).toEqual([
    false,
    null,
  ]);
});

test("T3's error item gives the class and reset", () => {
  const reset = utc(2026, 11, 16, 22, 50);
  expect(fromError(t3Error(reset), NOW)).toEqual([true, reset]);
});

test('an error that is not JSON is read as text, and JSON that is not an object is no limit', () => {
  expect(fromError('usage limit reached|1794783000', NOW)).toEqual([true, 1794783000 * SECOND_MS]);
  expect(fromError('[1, 2]', NOW)).toEqual([false, null]);
});

const POOL =
  'API Error: Server is temporarily limiting requests (not your usage limit) · No account can serve this request for ' +
  'claude-opus-5-5: all 2 accounts are at their quota or rate limit. Quota resets in 2h 37m.';
const NO_RESET = JSON.stringify({
  type: 'error',
  failure: { class: 'usage_limit', message: 'Claude API rate limit reached. Try again later.' },
});

test("an account pool's reset time is read from the chat's words when T3's error lacks it", () => {
  expect(fromError(NO_RESET, NOW)).toEqual([true, null]);
  expect(fromRun(NO_RESET, ['Working on it…', POOL], NOW)).toEqual([true, NOW + 2 * HOUR_MS + 37 * MINUTE_MS]);
  expect(fromRun(NO_RESET, [], NOW)).toEqual([true, null]);
  const reset = utc(2026, 11, 16, 22, 50);
  expect(fromRun(t3Error(reset), [POOL], NOW)).toEqual([true, reset]); // T3's own reset time comes first
});

test('a normal ending counts only if its last words are a short limit notice', () => {
  expect(fromRun('', ["You've hit your 5-hour limit · resets 1am (UTC)"], NOW)[0]).toBe(true);
  expect(fromRun('', ['Done. ' + 'The usage limit page now shows resets in 1h. '.repeat(10)], NOW)).toEqual([
    false,
    null,
  ]);
  const passing = JSON.stringify({ failure: { class: 'provider_error', message: 'overloaded' } });
  expect(fromRun(passing, ['x'.repeat(300)], NOW)).toEqual([false, null]);
});
