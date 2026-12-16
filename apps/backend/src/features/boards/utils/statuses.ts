// A board's statuses: the ones a new board starts with, and what a set of them must hold to be saved.
import { statusListProblem, type StatusRole, type StatusType } from '@agentlab/core/docket-model';
import { oneLine } from '@agentlab/core/text-rules';

// Linear's default workflow colours.
export const DEFAULT_STATUSES: { name: string; type: StatusType; color: string; role: StatusRole }[] = [
  { name: 'Backlog', type: 'backlog', color: '#bec2c8', role: 'backlog' },
  { name: 'Ready', type: 'unstarted', color: '#e2e2e2', role: 'ready' },
  { name: 'Working', type: 'started', color: '#f2c94c', role: 'working' },
  { name: 'Review', type: 'started', color: '#0f783c', role: 'review' },
  { name: 'Done', type: 'completed', color: '#5e6ad2', role: 'done' },
  { name: 'Canceled', type: 'canceled', color: '#95a2b3', role: 'canceled' },
];

const ROLE_WORD: Record<StatusRole, string> = {
  backlog: 'later work is filed',
  ready: 'the agent picks up',
  working: 'the agent works',
  review: 'pull requests are reviewed',
  done: 'done work goes',
  canceled: 'canceled work goes',
};

export interface StatusInput {
  id?: string | undefined;
  name: string;
  type: StatusType;
  color: string;
  role?: StatusRole | null | undefined;
  linear?: string | undefined;
}

// The names as one line of at most 40 characters.
export function tidyStatuses(rows: StatusInput[]): StatusInput[] {
  return rows.map((r) => ({ ...r, name: oneLine(r.name).slice(0, 40) }));
}

// What is wrong with the statuses, if anything: names unique, each role exactly once and on a status of its type.
export function statusProblem(rows: StatusInput[]): string | undefined {
  const p = statusListProblem(rows);
  if (!p) return undefined;
  switch (p.kind) {
    case 'unnamed':
      return 'Every status needs a name.';
    case 'color':
      return `${p.name}: the colour must be a #rrggbb value.`;
    case 'role-type':
      return `${p.name}: a ${p.type} status can’t be where ${ROLE_WORD[p.role]}.`;
    case 'duplicate':
      return 'Two statuses share a name.';
    case 'role-count':
      return `One status must be where ${ROLE_WORD[p.role]}.`;
  }
}
