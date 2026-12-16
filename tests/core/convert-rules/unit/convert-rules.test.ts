import { expect, test } from 'bun:test';
import { gigabytes } from '#packages/core/src/size-rules.ts';
import { convertWords, minutes, type ConvertHints } from '#packages/core/src/convert-rules.ts';

const GB = 2 ** 30;
const hints: ConvertHints = { interrupted: 'resume it', paused: ' · retry', blocked: ' · install it' };

test('a copy says how far it is, never 100% before it is done', () => {
  const copying = { state: 'copying', fresh: true, data: 27 * GB, passes: 1 };
  expect(convertWords({ ...copying, copied: 11.4 * GB, eta: 360 }, true, hints)).toEqual({
    text: 'Copying 42% · 11 of 27 GB · ~6 min left',
    value: 42,
    stuck: false,
  });
  expect(convertWords({ ...copying, copied: 30 * GB }, true, hints).value).toBe(99);
  expect(convertWords({ state: 'copying', copied: 1.2 * GB, passes: 2 }, true, hints).text).toBe(
    'Catching up (pass 2) · 1.2 GB so far',
  );
});

test('a duration in ms reads as minutes, then hours from 90 min', () => {
  expect(minutes(20_000)).toBe('1 min');
  expect(minutes(6 * 60_000)).toBe('6 min');
  expect(minutes(89 * 60_000)).toBe('89 min');
  expect(minutes(3 * 3_600_000)).toBe('3 h');
});

test('a stopped job and a stuck state say what to do, each caller in its own words', () => {
  expect(convertWords({ state: 'waiting' }, false, hints)).toEqual({
    text: 'Stopped (interrupted): resume it',
    stuck: true,
  });
  expect(convertWords({ state: 'paused', why: 'no room' }, false, hints).text).toBe('Paused: no room · retry');
  expect(convertWords({ state: 'blocked', why: 'rsync' }, true, hints).text).toBe('Waiting for rsync · install it');
  expect(convertWords({ state: 'done' }, true, hints).text).toBe('');
});

test('gigabytes counts in GiB or in decimal GB, as asked', () => {
  expect(gigabytes(1.5 * GB)).toBe('1.5');
  expect(gigabytes(2e9, 0, 'decimal')).toBe('2');
  expect(gigabytes(2e9, 1)).toBe('1.9');
});
