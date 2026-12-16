// What a push sends of an issue, from what the board has: pure, so the services only read and write.
import type { BoardRow, LinearPerson, ProjectRow, StatusRow } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import { keyOwner } from './people.ts';
import { linearStateOf } from './states.ts';
import type { IssueInput, LinearStateRow } from './types.ts';

// The issue as Linear is sent it. `parent`: the Linear id of its parent here ('' : not in Linear); `project`: its project.
export function inputOf(
  board: BoardRow,
  issue: IssueRow,
  status: StatusRow | undefined,
  states: LinearStateRow[],
  labelIds: Map<string, string>,
  parent: string,
  project: ProjectRow | undefined,
): IssueInput {
  const state = status ? linearStateOf(status, states) : undefined;
  const names = board.linear.label ? [...issue.labels, board.linear.label] : issue.labels;
  return {
    title: issue.title,
    description: issue.body,
    priority: issue.priority,
    estimate: issue.estimate,
    dueDate: issue.due || null,
    stateId: state?.id ?? '',
    labelIds: names.map((n) => labelIds.get(n.toLowerCase())).filter((x): x is string => x !== undefined),
    ...(issue.parent ? (parent ? { parentId: parent } : {}) : { parentId: issue.linearParent?.id ?? null }),
    ...(issue.project ? (project?.linear ? { projectId: project.linear } : {}) : { projectId: null }),
  };
}

// What a push failed with, for the issue's note: Linear's own failure by what it said, anything else as it came.
export function noteOf(error: unknown): string {
  const detail = typeof error === 'object' && error !== null && 'detail' in error ? error.detail : undefined;
  return (typeof detail === 'string' ? detail : String(error)).slice(0, 300);
}

// The Linear user the issue is for: the key's own for its owner (or their agents), a member by email; someone only
// Linear knows stays. undefined: nobody Linear knows, so Linear's assignee stays as it is. `email`: whom the assignee
// is for (an agent's owner).
export function assigneeIdOf(
  board: BoardRow,
  issue: IssueRow,
  email: string | undefined,
  me: LinearPerson,
  users: LinearPerson[],
): string | null | undefined {
  if (!issue.assignee) return issue.linearAssignee?.id ?? null;
  if (email === keyOwner(board)) return me.id;
  return users.find((u) => u.email === email)?.id;
}
