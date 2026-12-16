// What the hub, the digest and Needs you read of a conversation: its kind and its phase, from one place. A row of the
// tasks table and a task record both give the same facts.
import type { Phase as TaskPhase } from '@agentlab/core/companion-model';
import { PHASES } from '@agentlab/core/companion-model';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { kindOf, type Kind, type KindFacts } from './kinds.ts';
import { phaseOf, type Phase } from './phases.ts';

export interface ViewFacts extends KindFacts {
  phase: TaskPhase | '';
}

export interface View {
  kind: Kind;
  phase: Phase;
}

export function view(f: ViewFacts): View {
  return { kind: kindOf(f), phase: phaseOf(f.phase) };
}

// A failure is news for this long after it ended, then it is history.
export const FAILED_FOR_MS = 3 * DAY_MS;

// A conversation waits on the owner, or has stalled where they should look.
const asks = (p: Phase): boolean => p === 'held' || p === 'stalled';

// The task phases that wait on the owner or stall: Needs you's SQL reads these, never a list of its own.
export const NEEDS_TASK_PHASES: readonly TaskPhase[] = PHASES.filter((p) => asks(phaseOf(p)));

// How a list calls a conversation that is in trouble (stalled or failed), null for any other phase: Needs you and the
// digest both say it.
export const troubleWord = (p: Phase): 'Stuck' | 'Failed' | null =>
  p === 'stalled' ? 'Stuck' : p === 'failed' ? 'Failed' : null;

// What else makes a conversation need the owner beyond its phase: an item of its ledger waits on them, or a message of it
// failed and nothing has gone to the same person since. `ended`: when it failed (epoch ms), the failure's news window.
export interface NeedFacts {
  ended?: number | null;
  waiting?: boolean;
  unsent?: boolean;
}

// Does it wait on the owner, or has it gone wrong where they should look: what Needs you, the menu's count and the digest
// list. A failed one counts for FAILED_FOR_MS after it ended.
export function needsYou(v: View, f: NeedFacts = {}, at = Date.now()): boolean {
  if (asks(v.phase) || f.waiting || f.unsent) return true;
  return v.phase === 'failed' && (f.ended ?? 0) >= at - FAILED_FOR_MS;
}
