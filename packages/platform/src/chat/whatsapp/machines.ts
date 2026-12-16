// The WhatsApp adapter's own records' machines.
import { setup } from 'xstate';
import { applyState } from '../../utils/machine.ts';

export type CallStatusState = 'working' | 'done' | 'in_t3' | 'answer' | 'moved';
export type CallStatusEvent =
  | { type: 'finish' } // its last word is DONE
  | { type: 'to_t3' } // its last word is IN_T3
  | { type: 'answer' } // edited into the answer
  | { type: 'move' }; // a fresh one took over
export type StatusDueState = 'due' | 'sent' | 'off';
export type StatusDueEvent = { type: 'send' } | { type: 'call_off' };

// A WhatsApp call's one status message: working (it says how long, edited as the work goes on), then its end: done or
// in_t3 (its last word, never edited again), answer (edited into the answer itself), or moved (a fresh one took over
// once WhatsApp no longer allowed the edit).
export const CALL_STATUS = setup({ types: { events: {} as CallStatusEvent } }).createMachine({
  id: 'call-status',
  initial: 'working',
  states: {
    working: { on: { finish: 'done', to_t3: 'in_t3', answer: 'answer', move: 'moved' } },
    done: {},
    in_t3: {},
    answer: {},
    moved: {},
  },
});

// The owner's own call's status message before it shows: due STATUS_DELAY after the call, sent once that passed, off
// when the answer came or the turn ended (before it showed, it never does).
export const STATUS_DUE = setup({ types: { events: {} as StatusDueEvent } }).createMachine({
  id: 'status-due',
  initial: 'due',
  states: { due: { on: { send: 'sent', call_off: 'off' } }, sent: { on: { call_off: 'off' } }, off: {} },
});

// The state a call's status message stored in `state` is in after `event`.
export function moveCallStatus(state: string | null | undefined, event: CallStatusEvent): CallStatusState {
  return applyState(CALL_STATUS, state, event) as CallStatusState;
}

// The state a due status message stored in `state` is in after `event`.
export function moveStatusDue(state: string | null | undefined, event: StatusDueEvent): StatusDueState {
  return applyState(STATUS_DUE, state, event) as StatusDueState;
}
