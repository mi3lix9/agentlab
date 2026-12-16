// Explicit state machines for the companion's records (kept by the tasks feature's state). Each is a real XState
// machine whose events name what happened to the record; a record's state is written only as `rec.state =
// applyState(M, rec.state, { type: ... })` (@agentlab/platform/utils/machine), which refuses an event the state has no
// way out for with IllegalStateError, a bug, never something to work around. utils/lifecycle.ts (a task's party, turn
// and phase), the ledger's items below and the machines below are the whole of the companion's lifecycle state.
import type { DecisionState, FileState, ItemKind, ItemState } from '@agentlab/core/companion-model';
import { applyState, IllegalStateError } from '@agentlab/platform/utils/machine';
import { setup, type EventFromLogic } from 'xstate';

export { IllegalStateError };

export type DraftState = 'pending' | 'posted' | 'revising' | 'editing' | 'discarded';
export type AskState = 'pending' | 'approved' | 'declined';
export type PollState = 'open' | 'closed';
export type RetryState = 'idle' | 'waiting' | 'sent';
export type CopyState = 'copied' | 'edited' | 'deleted' | 'failed';

// A product-update draft, by its folder: pending (previewed), posted, revising (a chat rewrites the posted update),
// editing (the rewrite is previewed: update the post in place, or keep it), discarded.
export const DRAFT = setup({
  types: {
    events: {} as
      | { type: 'post' } // the owner posts it, or updates the post in place
      | { type: 'discard' }
      | { type: 'revise' } // a chat starts rewriting the posted update
      | { type: 'edit' } // the rewrite is previewed
      | { type: 'keep' }, // the owner keeps the post as it was
  },
}).createMachine({
  id: 'draft',
  initial: 'pending',
  states: {
    pending: { on: { post: 'posted', discard: 'discarded' } },
    posted: { on: { revise: 'revising' } },
    revising: { on: { edit: 'editing' } },
    editing: { on: { post: 'posted', keep: 'posted' } },
    discarded: {},
  },
});

// A decision the hub answered: deciding (the same handler as the chat app's button runs), approved / declined, stale
// (it was no longer waiting: nothing was done), failed (the handler raised; it still waits in the chat app).
export type DecisionEvent =
  | { type: 'take' } // the hub's answer is taken and acted on
  | { type: 'approve' }
  | { type: 'decline' }
  | { type: 'stale' }
  | { type: 'fail' };

export const DECISION = setup({ types: { events: {} as DecisionEvent } }).createMachine({
  id: 'decision',
  initial: 'waiting',
  states: {
    waiting: { on: { take: 'deciding' } },
    deciding: { on: { approve: 'approved', decline: 'declined', stale: 'stale', fail: 'failed' } },
    approved: {},
    declined: {},
    stale: {},
    failed: {},
  },
});

// An ask in the requests channel: the owner approves or declines it once.
export const ASK = setup({
  types: { events: {} as { type: 'approve' } | { type: 'decline' } },
}).createMachine({
  id: 'ask',
  initial: 'pending',
  states: { pending: { on: { approve: 'approved', decline: 'declined' } }, approved: {}, declined: {} },
});

// A file the agent attached to a message: the gate decides the first state, the message's fate the last.
export const ATTACHMENT = setup({
  types: { events: {} as { type: 'send' } | { type: 'fail' } | { type: 'withhold' } },
}).createMachine({
  id: 'attachment',
  initial: 'ready',
  states: {
    ready: { on: { send: 'sent', fail: 'failed', withhold: 'withheld' } },
    held: {},
    sent: {},
    failed: {},
    withheld: {},
  },
});

// A task's automatic retry after a transient model failure: idle, waiting ("continue" due at `at`), sent.
export const RETRY = setup({
  types: {
    events: {} as
      | { type: 'wait' } // a transient failure: "continue" is due
      | { type: 'send' } // "continue" was said
      | { type: 'cancel' } // "continue" could not be said
      | { type: 'settle' }, // the sent "continue" had its grace
  },
}).createMachine({
  id: 'retry',
  initial: 'idle',
  states: {
    idle: { on: { wait: 'waiting' } },
    waiting: { on: { send: 'sent', cancel: 'idle' } },
    sent: { on: { settle: 'idle' } },
  },
});

export const POLL = setup({ types: { events: {} as { type: 'close' } } }).createMachine({
  id: 'poll',
  initial: 'open',
  states: { open: { on: { close: 'closed' } }, closed: {} },
});

// One message of a colleague's thread, copied into the case's copy thread.
export const COPY = setup({
  types: {
    events: {} as
      | { type: 'copy' } // the copy went through (after a failed one)
      | { type: 'fail' } // the copy failed
      | { type: 'edit' }
      | { type: 'delete' },
  },
}).createMachine({
  id: 'copy',
  initial: 'copied',
  states: {
    copied: { on: { edit: 'edited', delete: 'deleted' } },
    edited: { on: { edit: 'edited', delete: 'deleted' } },
    deleted: {},
    failed: { on: { copy: 'copied', fail: 'failed', delete: 'deleted' } },
  },
});

// The states each kind of ledger item may be in.
export const STATES: Readonly<Record<ItemKind, readonly ItemState[]>> = {
  in: ['received'],
  final: ['sent', 'silent'],
  message: ['received', 'awaiting_owner', 'approved', 'sent', 'refused', 'rejected', 'replaced', 'failed', 'dry_run'],
  edit: ['received', 'awaiting_owner', 'approved', 'sent', 'refused', 'rejected', 'replaced', 'failed'],
  approval: ['received', 'awaiting_owner', 'approved', 'rejected', 'replaced', 'withdrawn', 'refused'],
  credential: ['received', 'awaiting_owner', 'sent', 'rejected', 'refused', 'failed', 'lost'],
  poll_change: ['received', 'applied', 'refused'],
  review: ['received', 'applied', 'refused'],
};

export type ItemEvent =
  | { type: 'ask_owner' } // its card waits for the owner
  | { type: 'approve' }
  | { type: 'send' }
  | { type: 'apply' }
  | { type: 'refuse' }
  | { type: 'reject' } // the owner said no
  | { type: 'replace' } // a newer one took its place
  | { type: 'withdraw' }
  | { type: 'fail' }
  | { type: 'dry_run' } // not sent: a dry run
  | { type: 'lose' }; // the companion restarted

const ITEM_EVENT: Readonly<Partial<Record<ItemState, ItemEvent['type']>>> = {
  awaiting_owner: 'ask_owner',
  approved: 'approve',
  sent: 'send',
  applied: 'apply',
  refused: 'refuse',
  rejected: 'reject',
  replaced: 'replace',
  withdrawn: 'withdraw',
  failed: 'fail',
  dry_run: 'dry_run',
  lost: 'lose',
};

// The event that moves an item to `state` (what ledger.move is asked for); nothing moves one to received or silent.
export function itemEvent(state: ItemState): ItemEvent {
  const type = ITEM_EVENT[state];
  if (!type) throw new IllegalStateError(`no item moves to ${state}`);
  return { type };
}

// What each state takes, over every kind: a kind keeps only the moves between its own STATES.
const ITEM_ON: Readonly<Partial<Record<ItemState, readonly ItemState[]>>> = {
  received: ['awaiting_owner', 'approved', 'sent', 'applied', 'refused', 'replaced', 'failed', 'dry_run'],
  awaiting_owner: ['approved', 'sent', 'rejected', 'replaced', 'withdrawn', 'failed', 'lost'],
  approved: ['sent', 'failed'],
};

// What `from` takes in a kind with these states: event -> the state it goes to.
function takes(from: ItemState, states: readonly ItemState[]): Record<string, ItemState> {
  const to = (ITEM_ON[from] ?? []).filter((s) => states.includes(s));
  return Object.fromEntries(to.map((s) => [itemEvent(s).type, s]));
}

function itemMachine(kind: ItemKind) {
  const states = STATES[kind];
  return setup({ types: { events: {} as ItemEvent } }).createMachine({
    id: `${kind} item`,
    initial: states[0] ?? 'received',
    states: Object.fromEntries(states.map((from) => [from, { on: takes(from, states) }])),
  });
}

// Each kind's machine.
export const ITEM = Object.fromEntries(
  (Object.keys(STATES) as ItemKind[]).map((kind) => [kind, itemMachine(kind)]),
) as Record<ItemKind, ReturnType<typeof itemMachine>>;

// The state a record stored in `state` is in after `event`, each typed as the record's own state.
export function moveDraft(state: string | null | undefined, event: EventFromLogic<typeof DRAFT>): DraftState {
  return applyState(DRAFT, state, event) as DraftState;
}

export function moveDecision(state: string | null | undefined, event: DecisionEvent): DecisionState {
  return applyState(DECISION, state, event) as DecisionState;
}

export function moveAsk(state: string | null | undefined, event: EventFromLogic<typeof ASK>): AskState {
  return applyState(ASK, state, event) as AskState;
}

export function moveAttachment(state: string | null | undefined, event: EventFromLogic<typeof ATTACHMENT>): FileState {
  return applyState(ATTACHMENT, state, event) as FileState;
}

export function moveRetry(state: string | null | undefined, event: EventFromLogic<typeof RETRY>): RetryState {
  return applyState(RETRY, state, event) as RetryState;
}

export function movePoll(state: string | null | undefined, event: EventFromLogic<typeof POLL>): PollState {
  return applyState(POLL, state, event) as PollState;
}

export function moveCopy(state: string | null | undefined, event: EventFromLogic<typeof COPY>): CopyState {
  return applyState(COPY, state, event) as CopyState;
}

export function moveItem(kind: ItemKind, state: string | null | undefined, event: ItemEvent): ItemState {
  return applyState(ITEM[kind], state, event) as ItemState;
}
