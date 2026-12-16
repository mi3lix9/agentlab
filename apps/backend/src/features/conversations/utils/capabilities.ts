// What a conversation can be asked to do, decided in one place from what it is: the hub offers an action only when its
// verdict is yes, and the companion refuses it with the same reason when it arrives anyway.
import type { Capabilities, Verdict } from '@agentlab/core/hub-companions';

// The facts a verdict reads (the hub reads them from companion.db's tasks row, the companion from its record).
export interface Subject {
  status: string; // the card's coarse state: working, waiting, paused, done, stopped or failed
  case: { copy?: { md?: string | undefined } | null } | null; // null: not a case (the owner's own task)
}

const yes: Verdict = { ok: true };
const no = (reason: string): Verdict => ({ ok: false, reason });

const RUNNING = new Set(['working', 'waiting', 'paused']);

function copyAgain(s: Subject): Verdict {
  if (!s.case) return no('Only a case has a copy in your DM.');
  if (!s.case.copy?.md)
    return no('This conversation has no copy in your DM: it was answered in the sender’s own thread.');
  return yes;
}

function stop(s: Subject): Verdict {
  return RUNNING.has(s.status) ? yes : no('That task is not running.');
}

export function capabilities(s: Subject): Capabilities {
  return { copyAgain: copyAgain(s), stop: stop(s) };
}

// The reason an action is refused, '' when it is allowed.
export function why(v: Verdict): string {
  return v.ok ? '' : v.reason;
}
