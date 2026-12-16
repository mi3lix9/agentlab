// A comment's words and the threads it sits in: one level of replies, like Linear's.
import { handlesIn } from '@agentlab/core/docket-model';
import { authorKey } from './author.ts';
import type { CommentAuthor } from '@/features/comments/schema.ts';
import type { CommentOptions, CommentRow, NewComment } from './types.ts';

const MAX_WORDS = 20_000;

// What the person wrote, trimmed and cut at the longest a comment may be.
export const cleanBody = (text: string): string => text.trim().slice(0, MAX_WORDS);

// An id a sender may choose for a comment (a retried send finds the one it made).
export const isCommentId = (id: string): boolean => /^[\w-]{8,64}$/.test(id);

// The thread a reply goes in, when its parent is a comment of the same issue: the parent's thread.
export const threadOf = (up: CommentRow): string => up.parent || up.id;

// A change Linear has to take: the comment is there already (its edit or delete), or it goes with the next push.
export function linearPending(row: CommentRow, change: 'update' | 'delete'): { linearPending?: 'update' | 'delete' } {
  return row.linearId ? { linearPending: change } : {};
}

// The comment as it is first stored.
export function newComment(
  issue: string,
  author: CommentAuthor,
  body: string,
  parent: string,
  made: { id: string; created: number },
  opts: CommentOptions,
): NewComment {
  return {
    id: made.id,
    issue,
    parent,
    body,
    author,
    created: made.created,
    edited: 0,
    deleted: false,
    mentions: handlesIn(body),
    linearId: opts.linearId ?? '',
    linearPending: '',
    shared: false,
    resolved: 0,
    resolvedBy: '',
    linearResolved: false,
  };
}

// What the history says of a new comment: who, and the first of its words.
export function commentedDetail(author: CommentAuthor, body: string): string {
  const name = author.kind === 'linear' ? author.name : authorKey(author);
  return `${name}: ${body.slice(0, 200)}`;
}

// The comments people see: a deleted one stays (empty) while its thread has replies.
export function shownIn(rows: CommentRow[]): CommentRow[] {
  const threads = new Set(rows.filter((c) => !c.deleted).map((c) => c.parent));
  return rows.filter((c) => !c.deleted || threads.has(c.id));
}
