// What the Linear sync decides without reading or writing anything: where a pull starts, which version is stale, the
// relations and statuses it takes, and what a failure says.
import { describe, expect, test } from 'bun:test';
import type { LinearSettings } from '#backend/src/features/boards/index.ts';
import type { RelationRow } from '#backend/src/features/issues/index.ts';
import { noteOf } from '#backend/src/features/linear/utils/push.ts';
import { troubleOf } from '#backend/src/features/linear/utils/failures.ts';
import { byUpdate, isStale, relationChanges, since } from '#backend/src/features/linear/utils/pull.ts';
import { keyCandidate, statusPlan } from '#backend/src/features/linear/utils/settings.ts';
import type { LinearIssue, LinearRelation, LinearStateRow } from '#backend/src/features/linear/utils/types.ts';

const DAY = 86_400_000;
const issueAt = (updatedAt: string) => ({ updatedAt }) as LinearIssue;

describe('where a pull starts', () => {
  const now = Date.parse('2026-06-30T12:00:00Z');

  test('two minutes before the last change seen', () => {
    const settings = { cursor: Date.parse('2026-06-30T11:00:00Z') } as LinearSettings;
    expect(since(settings, now, false)).toBe('2026-06-30T10:58:00.000Z');
  });

  test('with none seen, the last 90 days, or everything for an import', () => {
    const settings = { cursor: 0 } as LinearSettings;
    expect(since(settings, now, false)).toBe(new Date(now - 90 * DAY).toISOString());
    expect(since(settings, now, true)).toBe(new Date(0).toISOString());
  });

  test('the oldest change is taken first', () => {
    const sorted = byUpdate([issueAt('2026-06-03T00:00:00Z'), issueAt('2026-06-01T00:00:00Z')]);
    expect(sorted.map((i) => i.updatedAt)).toEqual(['2026-06-01T00:00:00Z', '2026-06-03T00:00:00Z']);
  });

  test('a pull skips the version it saw, a re-sync takes it again, an older one is always stale', () => {
    const seen = Date.parse('2026-06-02T00:00:00Z');
    const same = issueAt('2026-06-02T00:00:00Z');
    expect(isStale(seen, same, true)).toBe(true);
    expect(isStale(seen, same, false)).toBe(false);
    expect(isStale(seen, issueAt('2026-06-01T00:00:00Z'), false)).toBe(true);
    expect(isStale(seen, issueAt('2026-06-03T00:00:00Z'), true)).toBe(false);
    expect(isStale(0, same, true)).toBe(false);
  });
});

describe('the relations a pull takes', () => {
  const ref = (id: string) => ({ id, identifier: id.toUpperCase(), title: id, url: '', state: '', type: '' });
  const relation = (id: string, type: string, from: string, to: string): LinearRelation => ({
    id,
    type,
    from: ref(from),
    to: ref(to),
  });
  const ids = new Map([
    ['lin-a', 'issue-a'],
    ['lin-b', 'issue-b'],
  ]);
  const idOf = (linearId: string) => ids.get(linearId) ?? '';

  test('a new relation is added with a type Docket has; one only Linear has keeps its reference', () => {
    const { add, set, drop } = relationChanges(
      [],
      [relation('r1', 'similar', 'lin-a', 'lin-b'), relation('r2', 'blocks', 'lin-a', 'lin-x')],
      idOf,
    );
    expect(set).toEqual([]);
    expect(drop).toEqual([]);
    expect(add).toEqual([
      { issue: 'issue-a', type: 'related', to: 'issue-b', ref: null, linearId: 'r1' },
      { issue: 'issue-a', type: 'blocks', to: '', ref: ref('lin-x'), linearId: 'r2' },
    ]);
  });

  test('a relation Docket made is linked to Linear’s, and one Linear dropped goes', () => {
    const rows = [
      { id: 'a', issue: 'issue-a', to: 'issue-b', type: 'blocks', linearId: '', gone: false },
      { id: 'b', issue: 'issue-b', to: 'issue-a', type: 'related', linearId: 'r-old', gone: false },
    ] as RelationRow[];
    const { add, set, drop } = relationChanges(rows, [relation('r1', 'blocks', 'lin-a', 'lin-b')], idOf);
    expect(add).toEqual([]);
    expect(set).toEqual([{ id: 'a', issue: 'issue-a', to: 'issue-b', ref: null, type: 'blocks', linearId: 'r1' }]);
    expect(drop.map((r) => r.id)).toEqual(['b']);
  });
});

describe('a board taken from a team', () => {
  test('its key is the team’s own when it fits, then numbered', () => {
    expect(keyCandidate('ENG', 1)).toBe('ENG');
    expect(keyCandidate('ENG', 2)).toBe('ENG2');
    expect(keyCandidate('not a key', 1)).toBe('LIN');
  });

  test('each state is a status, and each role is on the first state of its type', () => {
    const state = (id: string, name: string, type: string, position: number): LinearStateRow => ({
      id,
      name,
      type,
      position,
      color: '#112233',
    });
    const plan = statusPlan([
      state('s2', 'Done', 'completed', 2),
      state('s0', 'Todo', 'unstarted', 0),
      state('s1', 'In Progress', 'started', 1),
    ]);
    expect(plan.map((p) => p.name).slice(0, 3)).toEqual(['Todo', 'In Progress', 'Done']);
    expect(plan.find((p) => p.linear === 's1')?.role).toBe('working');
    expect(plan.find((p) => p.name === 'Review')?.linear).toBe('');
  });
});

describe('what a failure says', () => {
  test('a refusal says its message and anything else as it came', () => {
    expect(troubleOf({ _tag: 'LinearRefused', message: 'No key.' })).toBe('No key.');
    expect(troubleOf('plain')).toBe('plain');
  });

  test('a note keeps Linear’s own words and stops at 300 characters', () => {
    expect(noteOf({ message: 'Linear is not answering.', detail: 'HTTP 429 Rate limited' })).toBe(
      'HTTP 429 Rate limited',
    );
    expect(noteOf('x'.repeat(400))).toHaveLength(300);
  });
});
