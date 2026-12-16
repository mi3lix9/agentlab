// A pull request handed to the owner's companion to review, as a machine: open (not picked up yet) -> taken (the
// companion started on it) -> done (its review published), refused (it can't, or it was late: not picked up within
// the pickup time, or no answer within the wait) or withdrawn (the owner stopped the review). Pure: the bridge and the
// review step move it; a move it does not allow throws. Its state is the handover row's.
import { setup, transition } from 'xstate';

export const HANDOVER_STATES = ['open', 'taken', 'done', 'refused', 'withdrawn'] as const;
export type HandoverState = (typeof HANDOVER_STATES)[number];

export type HandoverEvent =
  | { type: 'take' } // the companion picked it up; one that lost its job takes it again, still taken since then
  | { type: 'answer' } // its review is published, with a verdict
  | { type: 'refuse' } // it can't review it, or it was late
  | { type: 'withdraw' }; // the owner stopped the review: nobody answers it

export const handoverMachine = setup({ types: { events: {} as HandoverEvent } }).createMachine({
  id: 'handover',
  initial: 'open',
  states: {
    open: {
      on: {
        take: { target: 'taken' },
        answer: { target: 'done' },
        refuse: { target: 'refused' },
        withdraw: { target: 'withdrawn' },
      },
    },
    taken: {
      on: {
        take: { target: 'taken' },
        answer: { target: 'done' },
        refuse: { target: 'refused' },
        withdraw: { target: 'withdrawn' },
      },
    },
    done: { type: 'final' },
    refused: { type: 'final' },
    withdrawn: { type: 'final' },
  },
});

// The handover's next state; an event its state does not take is a bug, so it throws.
export function moveHandover(state: HandoverState, event: HandoverEvent): HandoverState {
  const snapshot = handoverMachine.resolveState({ value: state });
  if (!snapshot.can(event)) throw new Error(`a handover ${state} cannot take ${event.type}`);
  return transition(handoverMachine, snapshot, event)[0].value;
}

// Over: a late take or a hand-back sent again changes nothing.
export function handoverOver(state: HandoverState): boolean {
  return state === 'done' || state === 'refused' || state === 'withdrawn';
}
