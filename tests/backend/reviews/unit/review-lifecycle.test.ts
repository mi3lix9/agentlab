// The one lifecycle of a review: every move goes through `transition`, which applies the machine, keeps the wait with its
// state and records the step once; a restart picks a review up through `resume`.
import { fresh } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from 'bun:test';
import { asc, eq } from 'drizzle-orm';
import { IllegalStateError } from '@agentlab/platform/utils/machine';
import { events as eventsTable } from '@agentlab/platform/companion/tables';
import { COMP } from '#tests/backend/support/companion/env.ts';
import { REVIEW_STATES, type ReviewState } from '#backend/src/features/reviews/review.machine.ts';
import { resume, transition } from '#backend/src/features/reviews/utils/lifecycle.ts';
import { keyOfEntry } from '#backend/src/features/reviews/utils/record.ts';
import type { ReviewEntry } from '#backend/src/features/reviews/utils/shapes.ts';

const entry = (state: ReviewState): ReviewEntry => ({ id: 'example-org/app#5922', state, task: 'T:1' });

const steps = (key: string): { step: string; actor: string; outcome: string | undefined }[] =>
  COMP.db
    .select()
    .from(eventsTable)
    .where(eq(eventsTable.task, key))
    .orderBy(asc(eventsTable.id))
    .all()
    .map((e) => {
      const d = JSON.parse(e.detail ?? '{}') as { step: string; outcome?: string };
      return { step: d.step, actor: e.to ?? '', outcome: d.outcome };
    });

beforeEach(async () => {
  await fresh();
  COMP.db.delete(eventsTable).run();
  setSystemTime(new Date('2026-12-15T10:00:00Z'));
});

afterEach(() => {
  mock.restore();
  setSystemTime();
});

describe('transition', () => {
  test('every move the machine has records one step on the review, and the state is the one asked for', () => {
    const moves: [ReviewState, ReviewState, string][] = [
      ['requested', 'reviewing', 'started'],
      ['requested', 'waiting', 'waiting'],
      ['requested', 'failed', 'failed'],
      ['requested', 'stopped', 'stopped'],
      ['waiting', 'reviewing', 'waited'],
      ['waiting', 'requested', 'waited'],
      ['reviewing', 'waiting', 'waiting'],
      ['reviewing', 'handed', 'handed'],
      ['handed', 'publishing', 'publishing'],
      ['publishing', 'approved', 'done'],
      ['publishing', 'changes', 'done'],
      ['reviewing', 'asked', 'asked_owner'],
      ['asked', 'reviewing', 'reopened'],
      ['reviewing', 'failed', 'failed'],
      ['reviewing', 'stopped', 'stopped'],
      ['failed', 'reviewing', 'reopened'],
      ['stopped', 'reviewing', 'reopened'],
      ['approved', 'changes', 'done'],
      ['changes', 'approved', 'done'],
    ];
    for (const [from, to, step] of moves) {
      const e = entry(from);
      e.task = `T:${from}-${to}`;
      expect(transition(e, to, to === 'waiting' ? { why: 'limit' } : {})).toBe(true);
      expect(e.state).toBe(to);
      expect(steps(keyOfEntry(e)).map((s) => s.step)).toEqual([step]);
    }
  });

  test('a move the machine has no way for throws and leaves the review as it was', () => {
    for (const [from, to] of [
      ['approved', 'reviewing'],
      ['approved', 'failed'],
      ['changes', 'waiting'],
      ['requested', 'handed'],
      ['requested', 'approved'],
    ] as const) {
      const e = entry(from);
      expect(() => transition(e, to)).toThrow(IllegalStateError);
      expect(e.state).toBe(from);
      expect(steps(keyOfEntry(e))).toEqual([]);
    }
    expect(() => transition(entry('reviewing'), 'requested')).toThrow(IllegalStateError);
  });

  test('a move to where the review is records nothing', () => {
    for (const state of REVIEW_STATES.filter((s) => s !== 'requested')) {
      const e = entry(state);
      e.task = `T:same-${state}`;
      if (state === 'waiting') e.wait = { why: 'slot', since: Date.now() };
      expect(transition(e, state, state === 'waiting' ? { why: 'slot' } : {})).toBe(false);
      expect(steps(keyOfEntry(e))).toEqual([]);
    }
  });

  test('waiting keeps its reason and since, and a second look for the same reason changes nothing', () => {
    const e = entry('reviewing');
    transition(e, 'waiting', { why: 'limit', until: 1_000 });
    expect(e.wait).toEqual({ why: 'limit', since: Date.now(), until: 1_000 });
    setSystemTime(new Date('2026-12-15T10:05:00Z'));
    expect(transition(e, 'waiting', { why: 'limit', until: 1_000 })).toBe(false);
    expect(e.wait?.since).toBe(Date.parse('2026-12-15T10:00:00Z'));
    expect(steps(keyOfEntry(e)).map((s) => s.step)).toEqual(['waiting']);
    // a new reset time is a change of the wait, not a new step
    expect(transition(e, 'waiting', { why: 'limit', until: 2_000 })).toBe(true);
    expect(e.wait?.until).toBe(2_000);
    expect(steps(keyOfEntry(e)).map((s) => s.step)).toEqual(['waiting']);
    // another reason is a new wait, since now
    expect(transition(e, 'waiting', { why: 'sign_in' })).toBe(true);
    expect(e.wait).toEqual({ why: 'sign_in', since: Date.now() });
    expect(steps(keyOfEntry(e)).map((s) => s.step)).toEqual(['waiting', 'waiting']);
  });

  test('leaving a wait ends it and says how long it lasted', () => {
    const e = entry('requested');
    transition(e, 'waiting', { why: 'slot' });
    setSystemTime(new Date('2026-12-15T10:00:30Z'));
    transition(e, 'reviewing');
    expect(e.wait).toBeUndefined();
    const rows = COMP.db
      .select()
      .from(eventsTable)
      .where(eq(eventsTable.task, keyOfEntry(e)))
      .all();
    const waited = JSON.parse(rows.at(-1)?.detail ?? '{}') as { data?: { waited_ms?: number } };
    expect(waited.data?.waited_ms).toBe(30_000);
  });

  test('a step is kept under who moved it and what came of it', () => {
    const e = entry('reviewing');
    transition(e, 'stopped', { actor: 'owner', note: 'stopped from the hub' });
    expect(steps(keyOfEntry(e))).toEqual([{ step: 'stopped', actor: 'owner', outcome: 'stopped from the hub' }]);
  });

  test('a review with no task is traced on its request, and one with neither on its pull request', () => {
    expect(keyOfEntry({ id: 'o/r#1', job: 'review-o-r-1-1', task: 'T:9' })).toBe('T:9');
    expect(keyOfEntry({ id: 'o/r#1', job: 'review-o-r-1-1' })).toBe('review-o-r-1-1');
    expect(keyOfEntry({ id: 'o/r#1' })).toBe('o/r#1');
  });
});

describe('resume after a restart', () => {
  test('a handed review goes on to publishing and every other state stays, each recorded as picked up', () => {
    for (const [from, after] of [
      ['handed', 'publishing'],
      ['requested', 'requested'],
      ['waiting', 'waiting'],
      ['reviewing', 'reviewing'],
      ['publishing', 'publishing'],
      ['asked', 'asked'],
      ['failed', 'failed'],
      ['stopped', 'stopped'],
    ] as const) {
      const e = entry(from);
      e.task = `T:resume-${from}`;
      resume(e, 'its chat carries on');
      expect(e.state).toBe(after);
      expect(steps(keyOfEntry(e))).toEqual([{ step: 'resumed', actor: 'system', outcome: 'its chat carries on' }]);
    }
  });

  test('a review that was posted is never picked up again', () => {
    for (const state of ['approved', 'changes'] as const) {
      expect(() => {
        resume(entry(state), 'its chat carries on');
      }).toThrow(IllegalStateError);
    }
  });
});
