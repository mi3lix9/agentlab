// What the sync's operations can fail with (Linear's own failures, and the refusals of the boards, issues and comments
// they change rows through) and what a failure says.
import type { BoardForbidden, BoardNotFound, BoardRefused, StatusMissing } from '@/features/boards/index.ts';
import type { CommentForbidden, CommentNotFound, CommentRefused } from '@/features/comments/index.ts';
import type { IssueForbidden, IssueNotFound, IssueRefused } from '@/features/issues/index.ts';
import type { LinearNotFound, LinearRefused, LinearUnreachable } from '../errors.ts';

// What a person's call about a board's connection (its key, settings, import) is refused with.
export type LinearRefusal =
  LinearUnreachable | LinearRefused | LinearNotFound | BoardNotFound | BoardForbidden | BoardRefused;

// What a pull or a push of issues can fail with.
export type LinearFailure =
  | LinearUnreachable
  | LinearRefused
  | LinearNotFound
  | BoardNotFound
  | BoardForbidden
  | BoardRefused
  | StatusMissing
  | IssueNotFound
  | IssueForbidden
  | IssueRefused
  | CommentNotFound
  | CommentForbidden
  | CommentRefused;

// What an operation failed with, in words: a refusal says its message, anything else as it came.
export function troubleOf(error: unknown): string {
  const message = typeof error === 'object' && error !== null && 'message' in error ? error.message : undefined;
  return typeof message === 'string' ? message : String(error);
}
