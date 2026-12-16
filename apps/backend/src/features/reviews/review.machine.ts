// The companion's review lifecycle, a real XState machine and the one state of a review: requested -> waiting (and why) ->
// reviewing -> handed (its review.json taken) -> publishing -> approved | changes (posted, and done), or failed, stopped, or
// asked (the run ended on a question). A state is written only by `transition` (utils/lifecycle.ts), which applies
// `moveReview` and records the step; an event the state has no way out for throws, a bug, never something to work around.
// The stack under review and the hand-over of the agent's own pull request are other machines (handover.machine.ts).
import { say } from '@agentlab/platform/chat/when';
import { applyState, IllegalStateError, known } from '@agentlab/platform/utils/machine';
import { setup, type EventFromLogic } from 'xstate';

export const REVIEW_STATES = [
  'requested',
  'waiting',
  'reviewing',
  'handed',
  'publishing',
  'asked',
  'approved',
  'changes',
  'failed',
  'stopped',
] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];
export type StackState = 'reviewing' | 'done' | 'stopped';

// Why a review waits: no free slot (before it started, or held over the cap after), its author paused it, the agent's
// sign-in, the usage limit, the agent restarting, an earlier review of the same PR, the owner's answer, or another reason.
export const WAIT_WHYS = [
  'slot',
  'author_paused',
  'sign_in',
  'limit',
  'agent_restart',
  'earlier_review',
  'owner_answer',
  'other',
] as const;
export type WaitWhy = (typeof WAIT_WHYS)[number];

// How a waiting review reads in the card, the status line and the trace.
export const WAIT_TEXT: Readonly<Record<WaitWhy, string>> = {
  slot: 'waiting for a free slot',
  author_paused: 'its author paused reviews',
  sign_in: 'waiting for the agent to be signed in',
  limit: 'waiting for the usage limit to reset',
  agent_restart: 'waiting for the agent to restart',
  earlier_review: 'waiting for the earlier review of it to end',
  owner_answer: 'waiting for the owner to answer',
  other: 'waiting',
};

// How a wait reads on the card, the status line and in the trace: the usage limit and the sign-in say what holds the review
// (and until when, for the limit), the other waits read as WAIT_TEXT.
export function waitWords(why: WaitWhy, until?: number): string {
  if (why === 'limit') return `waiting: usage limit${until ? ` until ${say(until, 'near')}` : ''}`;
  if (why === 'sign_in') return 'waiting: sign-in';
  return WAIT_TEXT[why];
}

export interface ReviewEvent {
  type:
    | 'wait'
    | 'release'
    | 'review'
    | 'hand'
    | 'publish'
    | 'ask'
    | 'approve'
    | 'request_changes'
    | 'fail'
    | 'stop'
    | 'resume';
}

// The event that moves a review to each state; only a waiting review that was never started moves back to requested (what
// it waited for is over and its job is woken).
const REVIEW_EVENT: Readonly<Partial<Record<ReviewState, ReviewEvent['type']>>> = {
  requested: 'release',
  waiting: 'wait',
  reviewing: 'review',
  handed: 'hand',
  publishing: 'publish',
  asked: 'ask',
  approved: 'approve',
  changes: 'request_changes',
  failed: 'fail',
  stopped: 'stop',
};

// requested: asked, its job waits to start it; waiting: held, the `wait` says why; reviewing: its chat is running; handed:
// its chat handed over review.json; publishing: it is being posted on GitHub; approved | changes: posted, the verdict; asked:
// the run ended on a question; failed; stopped. Every state but requested reopens into any other when the chat runs again or
// the review is posted anyway; a posted review is posted again when re-run (approved <-> changes). `resume` is a restart
// picking a review up where it was: a handed one goes on to publishing.
export const LIVE: ReviewState[] = ['waiting', 'reviewing', 'handed', 'publishing'];
export const REVIEW_ENDS: ReviewState[] = ['approved', 'changes', 'failed', 'stopped', 'asked'];

function eventTo(state: ReviewState): ReviewEvent['type'] {
  const type = REVIEW_EVENT[state];
  if (!type) throw new IllegalStateError(`review: nothing moves to ${state}`);
  return type;
}

// What a reopening state takes: any other live or end state.
function reopens(from: ReviewState, resume: ReviewState): Record<string, ReviewState> {
  const to = [...LIVE, ...REVIEW_ENDS].filter((s) => s !== from);
  return { ...Object.fromEntries(to.map((s) => [eventTo(s), s])), resume };
}

// What a posted review takes: another verdict, or the same again.
const POSTED = { approve: 'approved', request_changes: 'changes' } as const;

export const REVIEW = setup({ types: { events: {} as ReviewEvent } }).createMachine({
  id: 'review',
  initial: 'requested',
  states: {
    // stopped: a Docket hand-over withdrawn before its review started
    requested: { on: { wait: 'waiting', review: 'reviewing', fail: 'failed', stop: 'stopped', resume: 'requested' } },
    waiting: { on: { ...reopens('waiting', 'waiting'), release: 'requested' } },
    reviewing: { on: reopens('reviewing', 'reviewing') },
    handed: { on: reopens('handed', 'publishing') },
    publishing: { on: reopens('publishing', 'publishing') },
    asked: { on: reopens('asked', 'asked') },
    failed: { on: reopens('failed', 'failed') },
    stopped: { on: reopens('stopped', 'stopped') },
    approved: { on: POSTED },
    changes: { on: POSTED },
  },
});

// A stored review state, checked: anything REVIEW doesn't name raises.
export function reviewState(state: string | null | undefined): ReviewState {
  return known(REVIEW, state) as ReviewState;
}

// The state a review stored in `from` is in after it moves to `to`.
export function moveReview(from: string | undefined, to: ReviewState): ReviewState {
  return applyState(REVIEW, from, { type: eventTo(to) }) as ReviewState;
}

// The state a review stored in `from` is in once a restart picked it up again.
export function resumedReview(from: string | undefined): ReviewState {
  return applyState(REVIEW, from, { type: 'resume' }) as ReviewState;
}

// A review state stored before the lifecycle had its waiting reasons: queued was requested, paused was waiting (for the
// agent's sign-in, else the usage limit; a slot hold is told apart on the next pass from its task), waiting (the chat asked
// the owner) was waiting for the owner's answer.
export function adoptState(
  state: string | undefined,
  signin: boolean,
): { state: ReviewState; why?: WaitWhy } | undefined {
  if (state === undefined) return undefined;
  if (state === 'queued') return { state: 'requested' };
  if (state === 'paused') return { state: 'waiting', why: signin ? 'sign_in' : 'limit' };
  if (state === 'waiting') return { state: 'waiting', why: 'owner_answer' };
  return { state: reviewState(state) };
}

// A GitHub stack under review, one PR at a time, bottom up.
export const STACK = setup({
  types: { events: {} as { type: 'finish' } | { type: 'stop' } },
}).createMachine({
  id: 'stack',
  initial: 'reviewing',
  states: { reviewing: { on: { finish: 'done', stop: 'stopped' } }, done: {}, stopped: {} },
});

// The state a stack stored in `state` is in after `event`.
export function moveStack(state: string | undefined, event: EventFromLogic<typeof STACK>): StackState {
  return applyState(STACK, state, event) as StackState;
}
