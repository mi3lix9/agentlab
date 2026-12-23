// Where a review's state changes: every move of an entry goes through `transition`, which applies the machine, keeps
// `wait` (why it waits and since when) with the state and records the step once. Nothing else writes `e.state`.
import { chatState } from '@/features/chat-state/index.ts';
import {
  moveReview,
  resumedReview,
  waitWords,
  type ReviewState,
  type WaitWhy,
} from '@/features/reviews/review.machine.ts';
import type { ReviewEntry, Wait } from './shapes.ts';
import { now } from './lookup.ts';
import { later } from './host.ts';
import { keyOfEntry, record, type Step } from './record.ts';

export interface Moved {
  why?: WaitWhy; // waiting: why
  until?: number; // waiting: when it is known to end (a usage limit's reset)
  actor?: string; // who moved it (default: the system)
  note?: string | undefined; // what came of it, for the trace
  link?: string | undefined;
  data?: Record<string, unknown>;
  at?: number; // when it happened, when the caller has the moment (default: now)
  replaced?: boolean; // stopped for a newer review
}

const DONE_TITLE: Partial<Record<ReviewState, string>> = { approved: 'Approved', changes: 'Changes requested' };

// What entering `to` from `from` is called in the trace.
function stepOf(from: ReviewState | undefined, to: ReviewState): Step {
  if (to === 'waiting') return 'waiting';
  if (to === 'requested') return 'waited';
  if (to === 'reviewing') {
    if (!from || from === 'requested') return 'started';
    return from === 'waiting' ? 'waited' : 'reopened';
  }
  if (to === 'approved' || to === 'changes') return 'done';
  if (to === 'asked') return 'asked_owner';
  return to; // handed, publishing, failed, stopped
}

// What the end of each wait reads as in the trace.
const WAITED_TITLE: Readonly<Record<WaitWhy, string>> = {
  slot: 'A slot is free, starting',
  author_paused: 'Reviews resumed, starting',
  sign_in: 'Signed in, starting',
  limit: 'Limit reset, starting',
  agent_restart: 'Agent is back, starting',
  earlier_review: 'Earlier review ended, starting',
  owner_answer: 'Answered, going on',
  other: 'Wait over, starting',
};

function titleOf(step: Step, to: ReviewState, how: Moved, was: Wait | undefined): string {
  if (step === 'waiting') {
    const words = waitWords(how.why ?? 'other', how.until);
    return words.startsWith('waiting') ? `${words.charAt(0).toUpperCase()}${words.slice(1)}` : `Waiting: ${words}`;
  }
  if (step === 'waited') return WAITED_TITLE[was?.why ?? 'other'];
  if (step === 'started') return 'Review started';
  if (step === 'reopened') return 'Back on the review';
  if (step === 'asked_owner') return 'Asked the owner a question';
  if (step === 'done') return DONE_TITLE[to] ?? to;
  if (step === 'handed') return 'Handed over its review';
  if (step === 'publishing') return 'Posting the review';
  if (step === 'failed') return 'Failed';
  return how.replaced ? 'Replaced by a newer review' : 'Stopped';
}

// Move entry `e` to `to`, recording the step; a move to where it is (and, waiting, for the same reason) records nothing.
// True when the entry's state or wait changed.
export function transition(e: ReviewEntry, to: ReviewState, how: Moved = {}): boolean {
  const from = e.state;
  const next = from === to ? to : moveReview(from, to);
  const why = to === 'waiting' ? (how.why ?? 'other') : undefined;
  const was = e.wait;
  const same = from === next && (why === undefined || was?.why === why);
  const waited = was && from === 'waiting' ? now() - was.since : 0;
  if (why) {
    const since = was?.why === why ? was.since : now();
    e.wait = { why, since, ...(how.until ? { until: how.until } : {}) };
  } else delete e.wait;
  e.state = next;
  if (same) return was?.until !== e.wait?.until;
  if (e.task) later('chat state', () => chatState.changed(e.task ?? '')); // its chat follows the state, once T3 shows it idle
  const step = stepOf(from, next);
  record(keyOfEntry(e), step, titleOf(step, next, how, was), {
    actor: how.actor ?? 'system',
    ...(how.note ? { outcome: how.note } : {}), // a wait's title already says what it waits for
    ...(how.link ? { link: how.link } : {}),
    ...(how.at ? { at: how.at } : {}),
    data: {
      ...(from ? { from } : {}),
      ...(why ? { why, since: e.wait?.since, ...(how.until ? { until: how.until } : {}) } : {}),
      ...(waited ? { waited_ms: waited } : {}),
      ...how.data,
    },
  });
  return true;
}

// A restart picked the review up where it was: the state stays, the step is recorded, `why` says how it was picked up.
export function resume(e: ReviewEntry, why: string): void {
  e.state = resumedReview(e.state);
  record(keyOfEntry(e), 'resumed', `Picked up again after a restart: ${why}`, {
    actor: 'system',
    outcome: why,
    data: { state: e.state },
  });
}
