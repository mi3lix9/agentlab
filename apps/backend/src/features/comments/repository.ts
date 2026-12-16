// The comments' rows: an issue's comments, their threads and the reactions on them. Reads and writes, no rules.
import { and, asc, count, eq, inArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { comments, reactions } from './schema.ts';
import type { CommentPatch, CommentRow, NewComment, ReactionRow } from './utils/types.ts';

export class CommentsRepository extends Context.Service<
  CommentsRepository,
  {
    readonly byId: (id: string) => Effect.Effect<CommentRow | undefined>;
    // the comment Linear knows by this id
    readonly byLinearId: (linearId: string) => Effect.Effect<CommentRow | undefined>;
    readonly insert: (row: NewComment) => Effect.Effect<CommentRow>;
    readonly update: (id: string, patch: CommentPatch) => Effect.Effect<void>;
    // an issue's comments in the order they were made (those made in one millisecond keep theirs)
    readonly ofIssue: (issue: string) => Effect.Effect<CommentRow[]>;
    // the comments that start a thread
    readonly threadsOf: (issue: string) => Effect.Effect<CommentRow[]>;
    // a thread's replies, the oldest first
    readonly replies: (issue: string, root: string) => Effect.Effect<CommentRow[]>;
    // the comments that are not deleted, by issue (only those with a comment)
    readonly counts: (issues: string[]) => Effect.Effect<Map<string, number>>;
    readonly reactionsOf: (comment: string) => Effect.Effect<ReactionRow[]>;
    readonly reactionOf: (comment: string, emoji: string, who: string) => Effect.Effect<ReactionRow | undefined>;
    // anyone's reaction with this emoji on the comment
    readonly hasEmoji: (comment: string, emoji: string) => Effect.Effect<boolean>;
    readonly addReaction: (row: ReactionRow) => Effect.Effect<void>;
    readonly removeReaction: (comment: string, emoji: string, who: string) => Effect.Effect<void>;
  }
>()('agentlab/comments/CommentsRepository') {
  static readonly make = Effect.gen(function* make() {
    const db = yield* Database;
    return {
      byId: (id) => Effect.sync(() => db.select().from(comments).where(eq(comments.id, id)).get()),
      byLinearId: (linearId) =>
        Effect.sync(() => db.select().from(comments).where(eq(comments.linearId, linearId)).get()),
      insert: (row) => Effect.sync(() => db.insert(comments).values(row).returning().get()),
      update: (id, patch) =>
        Effect.sync(() => {
          db.update(comments).set(patch).where(eq(comments.id, id)).run();
        }),
      ofIssue: (issue) =>
        Effect.sync(() =>
          db
            .select()
            .from(comments)
            .where(eq(comments.issue, issue))
            .orderBy(asc(comments.created), sql`rowid`)
            .all(),
        ),
      threadsOf: (issue) =>
        Effect.sync(() =>
          db
            .select()
            .from(comments)
            .where(and(eq(comments.issue, issue), eq(comments.parent, '')))
            .all(),
        ),
      replies: (issue, root) =>
        Effect.sync(() =>
          db
            .select()
            .from(comments)
            .where(and(eq(comments.issue, issue), eq(comments.parent, root)))
            .all()
            .sort((a, b) => a.created - b.created),
        ),
      counts: (ids) =>
        Effect.sync(
          () =>
            new Map(
              db
                .select({ issue: comments.issue, n: count() })
                .from(comments)
                .where(and(inArray(comments.issue, ids), eq(comments.deleted, false)))
                .groupBy(comments.issue)
                .all()
                .map((r) => [r.issue, r.n]),
            ),
        ),
      reactionsOf: (comment) =>
        Effect.sync(() => db.select().from(reactions).where(eq(reactions.comment, comment)).all()),
      reactionOf: (comment, emoji, who) =>
        Effect.sync(() =>
          db
            .select()
            .from(reactions)
            .where(and(eq(reactions.comment, comment), eq(reactions.emoji, emoji), eq(reactions.who, who)))
            .get(),
        ),
      hasEmoji: (comment, emoji) =>
        Effect.sync(
          () =>
            db
              .select()
              .from(reactions)
              .where(and(eq(reactions.comment, comment), eq(reactions.emoji, emoji)))
              .get() !== undefined,
        ),
      addReaction: (row) =>
        Effect.sync(() => {
          db.insert(reactions).values(row).run();
        }),
      removeReaction: (comment, emoji, who) =>
        Effect.sync(() => {
          db.delete(reactions)
            .where(and(eq(reactions.comment, comment), eq(reactions.emoji, emoji), eq(reactions.who, who)))
            .run();
        }),
    } satisfies CommentsRepository['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
