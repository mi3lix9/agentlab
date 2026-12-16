// The Telegram adapter's own records' machines.
import { setup } from 'xstate';
import { applyState, known } from '../../utils/machine.ts';

export type GuestState = 'held' | 'shown' | 'answered' | 'moved';
export type GuestEvent =
  | { type: 'hold' } // a mention holds a new query
  | { type: 'show' } // the reply's first words are out
  | { type: 'answer' } // the turn ended on it
  | { type: 'move' }; // the conversation continues in private

// A Telegram guest conversation's one reply: held (the mention's query waits for its first words), shown (the reply is
// out and the turn goes on), answered (the turn ended on it), moved (continued in private: its chat starts a new one).
// A new mention in the conversation holds a new query again.
export const GUEST = setup({ types: { events: {} as GuestEvent } }).createMachine({
  id: 'guest-reply',
  initial: 'held',
  states: {
    held: { on: { hold: 'held', show: 'shown', answer: 'answered', move: 'moved' } },
    shown: { on: { hold: 'held', answer: 'answered', move: 'moved' } },
    answered: { on: { hold: 'held', move: 'moved' } },
    moved: {},
  },
});

// A stored guest state, checked: anything GUEST doesn't name raises.
export function guestState(state: string | null | undefined): GuestState {
  return known(GUEST, state) as GuestState;
}

// The state a guest reply stored in `state` is in after `event`.
export function moveGuest(state: string | null | undefined, event: GuestEvent): GuestState {
  return applyState(GUEST, state, event) as GuestState;
}
