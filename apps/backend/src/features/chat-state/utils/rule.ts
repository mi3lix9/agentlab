// The one rule for the state a T3 chat should be in, from the phase of the record that owns it: active while it works or
// waits on the owner (Needs you, an approval, a question to them, a pause that carries on by itself), settled once its
// record is answered, done, failed, stopped or waits on someone else. A settled chat still reads, and T3 puts it back in
// the owner's list when a message goes into it. Whether a turn is running is not the rule's: the manager never touches
// a chat while one is.
import type { Phase } from '@agentlab/core/companion-model';
import type { ConversationKind } from '@agentlab/core/conversation-rules';
import type { ReviewState } from '@/features/reviews/index.ts';
import type { Draft } from '@/features/tasks/index.ts';

export type ChatWant = 'active' | 'settled';

// What the rule says of one record now: the state, why in words (the trace reads it) and the signature of what the record
// stood at, which tells "the record changed" from "the owner changed the chat" (utils/manager.ts).
export interface Want {
  state: ChatWant;
  why: string;
  sig: string;
}

export type DraftStatus = NonNullable<Draft['status']>;

// What a record is, as far as the rule reads it: a task (every kind of conversation made of one), a review by its own
// state (its chat's turn ends before the review is posted) or a product-update draft by its status.
export type Subject =
  | {
      record: 'task';
      kind: ConversationKind;
      phase: Phase | ''; // a row written before phases works
      waitsOnOwner: boolean; // waiting_answer: the one waited on is the owner (else a colleague or the asker)
    }
  | { record: 'review'; state: ReviewState }
  | {
      record: 'draft';
      status: DraftStatus | undefined;
      superseded?: boolean; // a chat of an older revision: a newer revision's chat took over
    };

const ACTIVE = 'active' as const;
const SETTLED = 'settled' as const;

// Every phase of a task, one rule for every kind of conversation: [state, why].
export const TASK_PHASES: Readonly<Record<Phase, readonly [ChatWant, string]>> = {
  working: [ACTIVE, 'it is working'],
  waiting_owner: [ACTIVE, 'it waits on you'],
  waiting_answer: [ACTIVE, 'it asked you a question'],
  paused: [ACTIVE, 'it is paused and carries on by itself'],
  answered: [SETTLED, 'it was answered'],
  nothing_to_do: [SETTLED, 'there was nothing to do'],
  stopped: [SETTLED, 'it was stopped'],
  failed: [SETTLED, 'it failed'],
};
const ELSEWHERE = 'it waits on someone else' as const;

export const REVIEW_STATES_WANT: Readonly<Record<ReviewState, readonly [ChatWant, string]>> = {
  requested: [ACTIVE, 'the review is queued'],
  waiting: [ACTIVE, 'the review waits'],
  reviewing: [ACTIVE, 'the review is under way'],
  handed: [ACTIVE, 'the review is handed over, not posted yet'],
  publishing: [ACTIVE, 'the review is being posted'],
  asked: [ACTIVE, 'the review asked you a question'],
  approved: [SETTLED, 'the review was posted: approved'],
  changes: [SETTLED, 'the review was posted: changes requested'],
  failed: [SETTLED, 'the review failed'],
  stopped: [SETTLED, 'the review was stopped'],
};

export const DRAFT_STATUSES_WANT: Readonly<Record<DraftStatus, readonly [ChatWant, string]>> = {
  pending: [ACTIVE, 'the draft waits for your Post or Discard'],
  revising: [ACTIVE, 'the draft is being revised'],
  editing: [ACTIVE, 'the revised post waits for your Update or Keep'],
  posted: [SETTLED, 'the draft was posted'],
  discarded: [SETTLED, 'the draft was discarded'],
};

export function wanted(s: Subject): Want {
  if (s.record === 'review') {
    const [state, why] = REVIEW_STATES_WANT[s.state];
    return { state, why, sig: `review:${s.state}` };
  }
  if (s.record === 'draft') {
    if (s.superseded) return { state: SETTLED, why: 'a newer revision took over', sig: 'draft:superseded' };
    const status = s.status ?? 'pending';
    const [state, why] = DRAFT_STATUSES_WANT[status];
    return { state, why, sig: `draft:${status}` };
  }
  const phase = s.phase || 'working';
  const [state, why] = TASK_PHASES[phase];
  const elsewhere = phase === 'waiting_answer' && !s.waitsOnOwner;
  return {
    state: elsewhere ? SETTLED : state,
    why: elsewhere ? ELSEWHERE : why,
    sig: `${s.kind}:${phase}${phase === 'waiting_answer' ? `:${s.waitsOnOwner ? 'owner' : 'else'}` : ''}`,
  };
}
