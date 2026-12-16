import { describe, expect, test } from 'bun:test';
import {
  deriveHandle,
  handleOf,
  statusListProblem,
  type StatusRole,
  type StatusType,
} from '@agentlab/core/docket-rules';
import { emailKey, emailOf } from '@agentlab/core/person-rules';
import { ageText, minutesAgo, oneLine, plural } from '@agentlab/core/text-rules';

const row = (name: string, type: StatusType, role: StatusRole | null) => ({ name, type, color: '#bec2c8', role });
const GOOD = [
  row('Backlog', 'backlog', 'backlog'),
  row('Ready', 'unstarted', 'ready'),
  row('Working', 'started', 'working'),
  row('Review', 'started', 'review'),
  row('Done', 'completed', 'done'),
  row('Canceled', 'canceled', 'canceled'),
];

describe('statusListProblem', () => {
  test('a list with each role once on its own type has no problem', () => {
    expect(statusListProblem(GOOD)).toBeUndefined();
  });

  test('says which rule a list breaks and for which status', () => {
    expect(statusListProblem([row(' ', 'backlog', null), ...GOOD])).toEqual({ kind: 'unnamed' });
    expect(statusListProblem([{ ...row('Odd', 'backlog', null), color: 'red' }, ...GOOD])).toEqual({
      kind: 'color',
      name: 'Odd',
    });
    expect(statusListProblem([...GOOD.slice(0, 4), row('Shipped', 'started', 'done'), ...GOOD.slice(5)])).toEqual({
      kind: 'role-type',
      name: 'Shipped',
      type: 'started',
      role: 'done',
    });
    expect(statusListProblem([...GOOD, row(' ready ', 'unstarted', null)])).toEqual({
      kind: 'duplicate',
      name: 'ready',
    });
    expect(statusListProblem(GOOD.slice(0, 5))).toEqual({ kind: 'role-count', role: 'canceled' });
  });
});

describe('small rules', () => {
  test('a handle starts with a letter and is cut at 30', () => {
    expect(deriveHandle('3d artist')).toBe('d-artist');
    expect(deriveHandle('x'.repeat(40))).toHaveLength(30);
    expect(handleOf('  @@Sara ')).toBe('sara');
  });

  test('an email key is trimmed and lowercase', () => {
    expect(emailKey(' Sara@Example.com ')).toBe('sara@example.com');
  });

  test('an email is told from a name, a handle and a mention, as the agent may write it', () => {
    expect(emailOf('Omar@Acme.test')).toBe('omar@acme.test');
    expect(emailOf('mailto:omar@acme.test')).toBe('omar@acme.test');
    expect(emailOf('<mailto:omar@acme.test|omar@acme.test>')).toBe('omar@acme.test');
    for (const not of ['Omar Hejazi', '@omar.hejazi', '<@U087YF7QHKR>', 'omar@', 'a@b', 'a b@c.d', '']) {
      expect(emailOf(not)).toBe('');
    }
  });

  test('text is one line, counted and aged', () => {
    expect(oneLine('  a \n b\t c ')).toBe('a b c');
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(2, 'process', 'processes')).toBe('2 processes');
    expect(ageText(30_000)).toBe('1 h');
    expect(ageText(5 * 3_600_000)).toBe('5 h');
    expect(ageText(86_400_000)).toBe('1 d');
    expect(ageText(3 * 86_400_000 + 5000)).toBe('3 d');
    expect(minutesAgo(4 * 60_000)).toBe('4 min ago');
    expect(minutesAgo(-5000)).toBe('0 min ago');
  });
});
