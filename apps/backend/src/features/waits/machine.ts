// A usage wait's lifecycle as a machine: a chat a limit stopped, kept until the limit resets and "continue" is said. Pure:
// the resume job does the side effects (T3's reads, the "continue") and sends it what happened; a move its state does
// not take throws. Only the repository's move() writes `waits.state`, from this machine's result. The resume job is the
// wait's timer, never its state: a nudge the owner cancels leaves the wait waiting without a timer.
//
//   waiting: until the reset (due).
//   resetting: due: "continue" is being said, and tried again each minute while T3 refuses it.
//   resumed: "continue" was taken.
//   cancelled: nothing to continue: its chat went on first, or is settled (archived, deleted, marked settled, written
//   in, run since); the resume job says which.
import { setup } from 'xstate';

export const WAIT_STATES = ['waiting', 'resetting', 'resumed', 'cancelled'] as const;
export type WaitState = (typeof WAIT_STATES)[number];

export type WaitEvent =
  | { type: 'due' } // the resume job is about to say "continue"
  | { type: 'continued' } // T3 took it
  | { type: 'dropped' }; // the chat went on, or was settled, before "continue" was said

export const waitMachine = setup({ types: { events: {} as WaitEvent } }).createMachine({
  id: 'wait',
  initial: 'waiting',
  states: {
    waiting: { on: { due: 'resetting', dropped: 'cancelled' } },
    resetting: { on: { continued: 'resumed', dropped: 'cancelled' } },
    resumed: { type: 'final' },
    cancelled: { type: 'final' },
  },
});

// A wait that is not over: its chat may still be continued.
export const isOpen = (state: WaitState): boolean => state === 'waiting' || state === 'resetting';
