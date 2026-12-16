import { Machine } from './machine';

/**
 * One decision as the owner works it. A yes goes to the hub at once and waits there six seconds
 * (HOLD_MS), so Undo takes it back; a no waits here four seconds first, so Undo never needs the hub. Change opens a
 * one-line field whose text goes back to the companion.
 *
 *   waiting ─send→ sending ─→ held ─→ done            (Undo while held → undoing → waiting)
 *   waiting ─decline→ declining (4 s, Undo → waiting) ─→ deciding ─→ done
 *   waiting ─change→ changing ─submit→ submitting ─→ done
 *   any sending/deciding/submitting/undoing failure → failed ─retry→ waiting
 */
export type DecisionState =
  'waiting' | 'sending' | 'held' | 'undoing' | 'declining' | 'deciding' | 'changing' | 'submitting' | 'failed' | 'done';

export const DECISION = new Machine<DecisionState>('decision', {
  waiting: ['sending', 'declining', 'changing'],
  sending: ['held', 'failed'],
  held: ['undoing', 'done'],
  undoing: ['waiting', 'done', 'failed'],
  declining: ['waiting', 'deciding'],
  deciding: ['done', 'failed'],
  changing: ['waiting', 'submitting'],
  submitting: ['done', 'failed'],
  failed: ['waiting'],
  done: [],
});

/** The ones that hide the card: the owner has answered, whether or not it has gone out yet. */
export const answered = (s: DecisionState) => s === 'held' || s === 'declining' || s === 'deciding' || s === 'done';

/** How long a no waits for Undo before it goes to the hub. */
export const DECLINE_WAIT = 4000;
/** The hub's hold on a yes (apps/backend/src/features/inbox). */
export const HOLD = 6000;
