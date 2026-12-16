import { expect, test } from 'bun:test';
import { backoffMs } from '#packages/platform/src/utils/backoff.ts';
import { errorText, escapeRegExp, namesWord } from '#packages/platform/src/utils/text.ts';
import { pyDumps } from '#packages/platform/src/utils/json.ts';
import { fromIso, stamp } from '#packages/platform/src/utils/time.ts';
import { withTimeout } from '#packages/platform/src/utils/timeout.ts';

test('errorText reads an error, a plain value and an object', () => {
  const cycle: Record<string, unknown> = {};
  cycle['self'] = cycle;
  expect(errorText(new Error('boom'))).toBe('boom');
  expect(errorText('refused')).toBe('refused');
  expect(errorText(3)).toBe('3');
  expect(errorText({ code: 1 })).toBe('{"code":1}');
  expect(errorText(cycle)).toBe('an object that refers to itself');
});

test('escapeRegExp matches literally, also under the u flag', () => {
  expect(new RegExp(`^${escapeRegExp('/my-bot.x')}$`, 'iu').test('/MY-BOT.X')).toBe(true);
  expect(new RegExp(`^${escapeRegExp('a+b')}$`).test('aab')).toBe(false);
});

test('namesWord takes a whole word only', () => {
  expect(namesWord('api', 'fix the api please')).toBe(true);
  expect(namesWord('api', 'fix the api-gateway')).toBe(false);
  expect(namesWord('api', 'the API', { ignoreCase: true })).toBe(true);
});

test('backoff doubles from its base up to its cap', () => {
  expect([1, 2, 3, 9, 1000].map((n) => backoffMs(n, { baseMs: 1000, capMs: 60_000 }))).toEqual([
    1000, 2000, 4000, 60_000, 60_000,
  ]);
});

test('stamp writes epoch ms as ISO time; fromIso reads ISO time as ms', () => {
  expect(stamp(0)).toBe('1970-01-01T00:00:00.000Z');
  expect(stamp(1500)).toBe('1970-01-01T00:00:01.500Z');
  expect(fromIso('1970-01-01T00:00:01.500Z')).toBe(1500);
  expect(fromIso('')).toBe(0);
  expect(fromIso('soon')).toBe(0);
});

test("pyDumps writes Python json.dumps's bytes", () => {
  const value = { b: [1, 'é'], a: { c: null, gone: undefined }, e: [], f: {} };
  expect(pyDumps(value)).toBe('{"b": [1, "\\u00e9"], "a": {"c": null}, "e": [], "f": {}}');
  expect(pyDumps(value, { sortKeys: true })).toBe('{"a": {"c": null}, "b": [1, "\\u00e9"], "e": [], "f": {}}');
  expect(pyDumps({ k: [1, 2], s: 'x' }, { indent: 1 })).toBe('{\n "k": [\n  1,\n  2\n ],\n "s": "x"\n}');
  expect(pyDumps(['é😀', '\u007F'], { ascii: false })).toBe('["é😀", "\u007F"]');
  expect(pyDumps('😀\u007F')).toBe('"\\ud83d\\ude00\\u007f"');
  expect(pyDumps([Infinity, -Infinity, Number.NaN, 2n, new Date(0)])).toBe(
    '[Infinity, -Infinity, NaN, "2", "1970-01-01T00:00:00.000Z"]',
  );
  expect(pyDumps({ a: 1 }, { indent: 1 })).toBe(JSON.stringify({ a: 1 }, null, 1));
});

test('withTimeout answers with the work, or fails with its words once the time is up', async () => {
  expect(await withTimeout(Promise.resolve(3), 1000, () => 'late')).toBe(3);
  const never = new Promise<number>(() => undefined);
  const late = await withTimeout(never, 5, () => 'no answer in 0.005s').catch((error: unknown) => errorText(error));
  expect(late).toBe('no answer in 0.005s');
});
