// A Linear state and a board's status told apart: the type one has for the other.
import type { StatusType } from '@agentlab/core/docket-model';
import type { StatusRow } from '@/features/boards/index.ts';
import type { LinearStateRow } from './types.ts';

// A Linear state's type as a status's: triage is backlog, a duplicate is canceled (closed: never open work).
export function typeOf(linear: string): StatusType {
  if (linear === 'triage') return 'backlog';
  if (linear === 'duplicate') return 'canceled';
  return (['backlog', 'unstarted', 'started', 'completed', 'canceled'] as const).find((t) => t === linear) ?? 'backlog';
}

// A state of a review's own, by its name: "In Review" is a review, then "Ready For Merge" (a merge waits in review too).
const REVIEW_NAMES = [/review/i, /merge/i];

// The board's status (of its `all`) a Linear state is pulled as: its link, else one of its name, else the review for a
// state named as one (a Review status with no link is never read back as Working), else the first of its type.
export function statusFor(all: StatusRow[], state: { id: string; name?: string; type: string }): string {
  const name = state.name?.trim().toLowerCase() ?? '';
  const type = typeOf(state.type);
  return (
    (
      all.find((s) => s.linear === state.id) ??
      all.find((s) => name && s.type === type && s.name.trim().toLowerCase() === name) ??
      (REVIEW_NAMES.some((r) => r.test(state.name ?? ''))
        ? all.find((s) => s.type === type && s.role === 'review')
        : undefined) ??
      all.find((s) => s.type === type && s.role) ??
      all.find((s) => s.type === typeOf(state.type)) ??
      all[0]
    )?.id ?? ''
  );
}

// The state of the type a review is pushed as: the first named as a review.
function reviewState(ordered: LinearStateRow[], type: StatusType): LinearStateRow | undefined {
  for (const r of REVIEW_NAMES) {
    const found = ordered.find((s) => typeOf(s.type) === type && r.test(s.name));
    if (found) return found;
  }
  return undefined;
}

// The Linear state a status is pushed as: the one it is linked to, else one of the same name, else a review's named as
// one, else the first of its exact Linear type (Backlog never lands in Triage), else the first that pulls back as its type.
export function linearStateOf(status: StatusRow, states: LinearStateRow[]): LinearStateRow | undefined {
  const ordered = [...states].sort((a, b) => a.position - b.position);
  const name = status.name.trim().toLowerCase();
  return (
    ordered.find((s) => s.id === status.linear) ??
    ordered.find((s) => s.name.trim().toLowerCase() === name && typeOf(s.type) === status.type) ??
    (status.role === 'review' ? reviewState(ordered, status.type) : undefined) ??
    ordered.find((s) => s.type === status.type) ??
    ordered.find((s) => typeOf(s.type) === status.type)
  );
}
