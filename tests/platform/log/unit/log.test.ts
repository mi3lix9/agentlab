import { expect, test } from 'bun:test';
import { Failing, line, logger } from '#packages/platform/src/log/index.ts';

test('one line: time, service, level, parts', () => {
  const at = new Date('2026-12-03T10:00:00.000Z');
  expect(line('hub', 'warn', ['slow', { ms: 5 }, new RangeError('x')], at)).toBe(
    '2026-12-03T10:00:00.000Z hub warn slow {"ms":5} RangeError: x',
  );
});

test('a failure is logged once per new error, and its recovery once', () => {
  const lines: string[] = [];
  const failing = new Failing(logger('t', (l) => lines.push(l)));
  failing.failed('poll', 'down');
  failing.failed('poll', 'down');
  failing.worked('poll');
  failing.worked('poll');
  expect(lines.map((l) => l.split(' ').slice(2).join(' '))).toEqual([
    'error poll failed: down',
    'info poll works again',
  ]);
});
