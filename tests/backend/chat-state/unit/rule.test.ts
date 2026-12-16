import { expect, test } from 'bun:test';
import { PHASES, type Phase } from '@agentlab/core/companion-model';
import { KINDS } from '@agentlab/core/conversation-rules';
import { REVIEW_STATES } from '#backend/src/features/reviews/index.ts';
import {
  DRAFT_STATUSES_WANT,
  REVIEW_STATES_WANT,
  TASK_PHASES,
  wanted,
  type ChatWant,
  type DraftStatus,
} from '#backend/src/features/chat-state/index.ts';

// Active while the record works or waits on the owner; settled once it is done or waits on someone else.
const TASK_STATE: Record<Phase, ChatWant> = {
  working: 'active',
  waiting_owner: 'active',
  waiting_answer: 'active', // the owner is the one asked; someone else asked: settled (below)
  paused: 'active', // settling a paused chat cancels T3's automatic continue
  answered: 'settled',
  nothing_to_do: 'settled',
  stopped: 'settled',
  failed: 'settled',
};

test('every kind of conversation made of a task, in every phase, wants the state its phase says', () => {
  for (const kind of KINDS) {
    for (const phase of PHASES) {
      const want = wanted({ record: 'task', kind, phase, waitsOnOwner: true });
      expect(`${kind} ${phase} ${want.state}`).toBe(`${kind} ${phase} ${TASK_STATE[phase]}`);
    }
  }
});

test('a question waiting on someone else, not the owner, settles the chat', () => {
  for (const kind of KINDS) {
    expect(wanted({ record: 'task', kind, phase: 'waiting_answer', waitsOnOwner: false }).state).toBe('settled');
    // waitsOnOwner says nothing of any other phase
    for (const phase of PHASES.filter((p) => p !== 'waiting_answer')) {
      const mine = wanted({ record: 'task', kind, phase, waitsOnOwner: true });
      const theirs = wanted({ record: 'task', kind, phase, waitsOnOwner: false });
      expect(theirs.state).toBe(mine.state);
    }
  }
});

test('a row written before phases works', () => {
  expect(wanted({ record: 'task', kind: 'task', phase: '', waitsOnOwner: true }).state).toBe('active');
});

test('the table names every phase, review state and draft status, each with a reason', () => {
  expect(Object.keys(TASK_PHASES).toSorted()).toEqual([...PHASES].toSorted());
  expect(Object.keys(REVIEW_STATES_WANT).toSorted()).toEqual([...REVIEW_STATES].toSorted());
  expect(Object.keys(DRAFT_STATUSES_WANT).toSorted()).toEqual([
    'discarded',
    'editing',
    'pending',
    'posted',
    'revising',
  ]);
  for (const [state, why] of [
    ...Object.values(TASK_PHASES),
    ...Object.values(REVIEW_STATES_WANT),
    ...Object.values(DRAFT_STATUSES_WANT),
  ]) {
    expect(['active', 'settled']).toContain(state);
    expect(why).not.toBe('');
  }
});

test('a review follows its own state: its chat turn ends before the review is posted', () => {
  const want: Record<(typeof REVIEW_STATES)[number], ChatWant> = {
    requested: 'active',
    waiting: 'active',
    reviewing: 'active',
    handed: 'active',
    publishing: 'active',
    asked: 'active',
    approved: 'settled',
    changes: 'settled',
    failed: 'settled',
    stopped: 'settled',
  };
  for (const state of REVIEW_STATES)
    expect(`${state} ${wanted({ record: 'review', state }).state}`).toBe(`${state} ${want[state]}`);
});

test('a draft keeps its revision chats active until it is posted or discarded; no status reads as pending', () => {
  const want: Record<DraftStatus, ChatWant> = {
    pending: 'active',
    revising: 'active',
    editing: 'active',
    posted: 'settled',
    discarded: 'settled',
  };
  for (const [status, state] of Object.entries(want) as [DraftStatus, ChatWant][])
    expect(`${status} ${wanted({ record: 'draft', status }).state}`).toBe(`${status} ${state}`);
  expect(wanted({ record: 'draft', status: undefined }).state).toBe('active');
});

test('the chat of an older revision is settled whatever the draft is doing now', () => {
  for (const status of Object.keys(DRAFT_STATUSES_WANT) as DraftStatus[])
    expect(wanted({ record: 'draft', status, superseded: true })).toMatchObject({ state: 'settled' });
  expect(wanted({ record: 'draft', status: 'revising', superseded: true }).sig).not.toBe(
    wanted({ record: 'draft', status: 'posted' }).sig,
  );
});

test('the signature changes when the record does, and only then', () => {
  const sig = (phase: Phase, kind: (typeof KINDS)[number] = 'task', waitsOnOwner = true): string =>
    wanted({ record: 'task', kind, phase, waitsOnOwner }).sig;
  expect(sig('working')).toBe(sig('working'));
  expect(sig('working')).not.toBe(sig('answered'));
  // two phases that want the same state are still two records' states: the owner's choice holds for one only
  expect(sig('answered')).not.toBe(sig('failed'));
  expect(sig('waiting_answer', 'case', true)).not.toBe(sig('waiting_answer', 'case', false));
  expect(sig('answered', 'case')).not.toBe(sig('answered', 'errand'));
});
