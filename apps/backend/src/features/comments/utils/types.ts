// What the comments' services pass around: their rows, and the views of them people see.
import type { comments, reactions, CommentAuthor } from '@/features/comments/schema.ts';

export type CommentRow = typeof comments.$inferSelect;
export type NewComment = typeof comments.$inferInsert;
export type CommentPatch = Partial<typeof comments.$inferInsert>;
export type ReactionRow = typeof reactions.$inferSelect;

// A companion (or an agent itself, companion '') one comment @mentions.
export interface Asked {
  agent: string;
  companion: string;
  name: string;
}

export interface ReactionView {
  emoji: string;
  people: string[];
  mine: boolean;
}

export interface CommentView {
  id: string;
  parent: string;
  body: string;
  author: CommentAuthor;
  authorName: string;
  created: number;
  edited: number;
  deleted: boolean;
  reactions: ReactionView[];
  mentions: string[];
  linear: boolean;
  resolved: number;
  resolvedBy: string;
}

// What `insertComment` takes besides the words: an id the sender chose, and the time and Linear id of one Linear brought.
export interface CommentOptions {
  id?: string | undefined;
  created?: number;
  linearId?: string;
}
