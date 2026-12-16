// Times for people: one module, named forms, a 12-hour clock with AM/PM everywhere.
import { fresh } from '#tests/backend/support/companion/harness.ts';
import { companionFiles, companionSource } from '#tests/backend/support/companion/source.ts';
import { beforeEach, expect, test } from 'bun:test';
import { briefs } from '#backend/src/features/briefs/index.ts';
import * as when from '@agentlab/platform/chat/when';
import { DAY_MS, HOUR_MS } from '@agentlab/platform/utils/time';

beforeEach(fresh);

function at(y: number, mo: number, d: number, h: number, mi: number): number {
  return new Date(y, mo - 1, d, h, mi).getTime();
}

test.each([
  ['time', '9:05 AM'],
  ['day', 'Thu 9:05 AM'],
  ['date', 'Thu Oct 29, 9:05 AM'],
  ['stamp', 'Oct 29, 9:05 AM'],
] as const)('each form is twelve hour with no leading zeros: %s', (form, shown) => {
  expect(when.say(at(2026, 10, 29, 9, 5), form)).toBe(shown);
});

test('noon and midnight read as twelve', () => {
  expect(when.say(at(2026, 10, 29, 12, 0))).toBe('12:00 PM');
  expect(when.say(at(2026, 10, 29, 0, 30))).toBe('12:30 AM');
  expect(when.say(at(2026, 11, 7, 16, 45), 'stamp')).toBe('Nov 7, 4:45 PM');
});

test('near names the day only when it is more than a day away', () => {
  const soon = Date.now() + HOUR_MS;
  expect(when.say(soon, 'near')).toBe(when.say(soon, 'time'));
  const later = Date.now() + 3 * DAY_MS;
  expect(when.say(later, 'near')).toBe(when.say(later, 'day'));
});

// Only ISO stamps (for T3 and the agent to compute with), the log and a copy's file name (core/files.ts) may read the
// hour; anything else goes via when.
test('no time for people is written on a 24 hour clock', () => {
  const offenders: string[] = [];
  for (const name of companionFiles()) {
    if (name === 'when.ts' || name === 'core/files.ts') continue;
    companionSource(name)
      .split('\n')
      .forEach((line, i) => {
        const iso = line.includes('T${pad(at.getHours())}'); // an ISO stamp
        if (
          (/getHours\(\)|hour12|hourCycle|toLocaleTimeString|toTimeString/.test(line) && !iso) ||
          line.includes('HH:mm')
        ) {
          offenders.push(`${name}:${i + 1}: ${line.trim()}`);
        }
      });
  }
  expect(offenders).toEqual([]);
});

test('the agent is told to write times with am and pm', () => {
  const base = {
    ask: 'x',
    owner: 'Sam',
    conversation: briefs.conversationOf('D1', '5.1', { thread: false, msgs: [] }),
    lines: [],
    files: [],
    folder: 'f',
    channels: [],
    openPolls: [],
  };
  const p = briefs.task(base);
  expect(p).toContain(when.RULE);
  expect(briefs.sideAnswer('status?', 'record')).toContain(when.RULE);
  expect(briefs.task({ ...base, guest: 'Alex' })).toContain(when.RULE);
  expect(briefs.errand('Ali', 'asked you', 'Sam', 'x', [], [], 'f')).toContain(when.RULE);
});
