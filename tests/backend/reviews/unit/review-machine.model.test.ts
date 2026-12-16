// The review and stack machines, model-based: each is walked once, and the moves it has are the table written here.
import { describe, expect, test } from 'bun:test';
import { applyState, IllegalStateError, statesOf } from '@agentlab/platform/utils/machine';
import { expectRefusals, sorted, targets, walk, type Moves } from '#tests/support/machine-model.ts';
import {
  adoptState,
  moveReview,
  resumedReview,
  REVIEW,
  REVIEW_STATES,
  STACK,
  type ReviewState,
} from '#backend/src/features/reviews/review.machine.ts';

const OPEN = ['waiting', 'reviewing', 'handed', 'publishing', 'asked', 'approved', 'changes', 'failed', 'stopped'];
const other = (state: string): string[] => OPEN.filter((s) => s !== state);

// state -> the states it can move to
const REVIEW_TABLE: Record<string, string[]> = {
  requested: ['waiting', 'reviewing', 'failed', 'stopped', 'requested'],
  waiting: other('waiting').concat('waiting', 'requested'),
  reviewing: other('reviewing').concat('reviewing'),
  handed: other('handed'),
  publishing: other('publishing').concat('publishing'),
  asked: other('asked').concat('asked'),
  failed: other('failed').concat('failed'),
  stopped: other('stopped').concat('stopped'),
  approved: ['approved', 'changes'],
  changes: ['approved', 'changes'],
};
const OLD_STACK = { reviewing: ['done', 'stopped'], done: [], stopped: [] };

// a review's events: each named for where it goes
const REVIEW_EVENTS: Record<string, string> = {
  review: 'reviewing',
  wait: 'waiting',
  release: 'requested',
  hand: 'handed',
  publish: 'publishing',
  ask: 'asked',
  approve: 'approved',
  request_changes: 'changes',
  fail: 'failed',
  stop: 'stopped',
};

describe('the review machine', () => {
  const moves = walk(REVIEW);

  test('it names the lifecycle states, and its moves are the table', () => {
    expect(statesOf(REVIEW).sort()).toEqual([...REVIEW_STATES].sort());
    expect(targets(moves)).toEqual(sorted(REVIEW_TABLE));
  });

  test('every event goes where its name says, and nothing else', () => {
    for (const on of Object.values(moves)) {
      for (const [type, to] of Object.entries(on)) {
        if (type !== 'resume') expect(REVIEW_EVENTS[type]).toBe(to);
      }
    }
    expect(moves['requested']).toEqual({
      wait: 'waiting',
      review: 'reviewing',
      fail: 'failed',
      stop: 'stopped',
      resume: 'requested',
    });
    expect(moves['approved']).toEqual({ approve: 'approved', request_changes: 'changes' });
  });

  test('every other event is refused, and a state it does not name is too', () => {
    expectRefusals(REVIEW, moves);
  });

  test('restart resume is a transition: a handed review goes on to publishing, any other stays', () => {
    expect(resumedReview('handed')).toBe('publishing');
    for (const state of ['waiting', 'reviewing', 'publishing', 'asked', 'failed', 'stopped', 'requested']) {
      expect(resumedReview(state)).toBe(state as ReviewState);
    }
    expect(() => resumedReview('approved')).toThrow(IllegalStateError);
    expect(() => resumedReview(undefined)).toThrow(IllegalStateError);
  });

  test('moveReview moves a stored state to the state asked for', () => {
    for (const from of REVIEW_STATES) {
      const named = Object.entries(moves[from] ?? {}).filter(([type]) => type !== 'resume');
      const reachable = new Set(named.map(([, to]) => to));
      for (const next of REVIEW_STATES) {
        if (reachable.has(next)) expect(moveReview(from, next)).toBe(next);
        else expect(() => moveReview(from, next)).toThrow(IllegalStateError);
      }
    }
    expect(() => moveReview(undefined, 'reviewing')).toThrow(IllegalStateError);
  });

  test('a state stored before the lifecycle maps onto it', () => {
    expect(adoptState('queued', false)).toEqual({ state: 'requested' });
    expect(adoptState('paused', true)).toEqual({ state: 'waiting', why: 'sign_in' });
    expect(adoptState('paused', false)).toEqual({ state: 'waiting', why: 'limit' });
    expect(adoptState('waiting', false)).toEqual({ state: 'waiting', why: 'owner_answer' });
    expect(adoptState('approved', false)).toEqual({ state: 'approved' });
    expect(adoptState(undefined, false)).toBeUndefined();
    expect(() => adoptState('nope', false)).toThrow(IllegalStateError);
  });
});

describe('the stack machine', () => {
  const moves: Moves = walk(STACK);

  test('it names the states the old table did, and its moves are exactly the old ones', () => {
    expect(statesOf(STACK).sort()).toEqual(Object.keys(OLD_STACK).sort());
    expect(targets(moves)).toEqual(sorted(OLD_STACK));
    expect(moves).toEqual({ reviewing: { finish: 'done', stop: 'stopped' }, done: {}, stopped: {} });
  });

  test('every other event is refused, and a stack that ended takes nothing', () => {
    expectRefusals(STACK, moves);
    expect(applyState(STACK, 'reviewing', { type: 'stop' })).toBe('stopped');
    expect(() => applyState(STACK, 'stopped', { type: 'finish' })).toThrow(IllegalStateError);
  });
});
