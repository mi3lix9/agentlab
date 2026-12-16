// An issue's link to its Linear issue (issue_linear) as the rest of the service reads it: the only place that knows how
// that table maps to an issue's link. Reading and writing the rows is the repository's.
import type { LinearPerson } from '@/features/boards/index.ts';
import type { issueLinear, LinearRef, LinearSync } from '@/features/issues/schema.ts';

// An issue's link to Linear as the rest of the service reads it ('' and 0: none).
export interface IssueLink {
  linearId: string;
  linearKey: string;
  linearUrl: string;
  linearSeen: number; // Linear's updatedAt (ms) when last pulled or pushed
  linearSync: LinearSync;
  linearAssignee: LinearPerson | null; // Linear's assignee when they are not on the board
  linearParent: LinearRef | null; // a parent in Linear that is not on the board
}

export const LINK_KEYS = [
  'linearId',
  'linearKey',
  'linearUrl',
  'linearSeen',
  'linearSync',
  'linearAssignee',
  'linearParent',
] as const satisfies readonly (keyof IssueLink)[];

export const NO_LINK: IssueLink = {
  linearId: '',
  linearKey: '',
  linearUrl: '',
  linearSeen: 0,
  linearSync: { state: '', note: '' },
  linearAssignee: null,
  linearParent: null,
};

type LinkRow = typeof issueLinear.$inferSelect;

export function linkOf(row: LinkRow | null | undefined): IssueLink {
  if (!row) return NO_LINK;
  return {
    linearId: row.linearId ?? '',
    linearKey: row.linearKey ?? '',
    linearUrl: row.url ?? '',
    linearSeen: row.seenMs,
    linearSync: { state: row.sync, note: row.note },
    linearAssignee: row.assigneeId
      ? {
          id: row.assigneeId,
          name: row.assigneeName ?? '',
          email: row.assigneeEmail ?? '',
          avatar: row.assigneeAvatar ?? '',
        }
      : null,
    linearParent: row.parentId
      ? {
          id: row.parentId,
          identifier: row.parentKey ?? '',
          title: row.parentTitle ?? '',
          url: row.parentUrl ?? '',
          state: row.parentState ?? '',
          type: row.parentType ?? '',
        }
      : null,
  };
}

// The count of changes waiting to go after one more (the sync machine's `changed`).
export const nextRev = (rev: number): number => rev + 1;

// Whether nothing is left of the link: its row goes.
export const emptyLink = (l: IssueLink): boolean =>
  !l.linearId && !l.linearKey && !l.linearSeen && !l.linearSync.state && !l.linearAssignee && !l.linearParent;

// The link as the row's columns keep it, at revision `rev`.
export function linkColumns(next: IssueLink, rev: number) {
  return {
    linearId: next.linearId || null,
    linearKey: next.linearKey || null,
    url: next.linearUrl || null,
    seenMs: next.linearSeen,
    sync: next.linearSync.state || 'ok',
    note: next.linearSync.note,
    rev,
    assigneeId: next.linearAssignee?.id ?? null,
    assigneeName: next.linearAssignee?.name ?? null,
    assigneeEmail: next.linearAssignee?.email ?? null,
    assigneeAvatar: next.linearAssignee?.avatar ?? null,
    parentId: next.linearParent?.id ?? null,
    parentKey: next.linearParent?.identifier ?? null,
    parentTitle: next.linearParent?.title ?? null,
    parentUrl: next.linearParent?.url ?? null,
    parentState: next.linearParent?.state ?? null,
    parentType: next.linearParent?.type ?? null,
  };
}

// --- what was sent --------------------------------------------------------------------------------------------------

export const KEPT_PUSHES = 10; // per issue and field

export interface Push {
  value: string;
  pushedMs: number;
  remoteUpdatedMs: number;
}
