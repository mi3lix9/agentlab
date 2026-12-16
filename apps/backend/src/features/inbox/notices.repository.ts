// Docket's notices table, and the few rows of the issue, board, comment and follower tables a notice or a Needs-you row
// names: reads and writes, no rules.
import { and, desc, count, eq, gte, inArray, ne, type SQL } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { boards } from '@/features/boards/index.ts';
import { comments } from '@/features/comments/index.ts';
import { issueLinear, issues, subscribers } from '@/features/issues/index.ts';
import { notices } from './docket.schema.ts';

export type NoticeRow = typeof notices.$inferSelect;
export type NewNotice = typeof notices.$inferInsert;

// An issue as a Needs-you row names it, before its identifier is made: number, Linear key, title, board key.
export interface NeedIssue {
  number: number;
  linearKey: string | null;
  title: string;
  board: string;
}

// An agent's start that waits for its owner's OK.
export interface StartAsk {
  id: string;
  agent: string;
  companion: string;
  why: string;
  at: number;
}

export class InboxNoticesRepository extends Context.Service<
  InboxNoticesRepository,
  {
    // whether the issue's start waits for its agent's owner's OK
    readonly startAsks: (issue: string) => Effect.Effect<boolean>;
    // the issues of a person's unread ask notices
    readonly unreadAskIssues: (email: string) => Effect.Effect<(string | null)[]>;
    readonly unreadOthers: (email: string) => Effect.Effect<number>;
    readonly insert: (values: NewNotice) => Effect.Effect<number>; // the notice's id
    readonly followers: (issue: string) => Effect.Effect<string[]>;
    readonly newest: (email: string, limit: number) => Effect.Effect<NoticeRow[]>;
    // their newest notices since `since` that are not asks
    readonly shown: (email: string, since: number, limit: number) => Effect.Effect<NoticeRow[]>;
    readonly comment: (id: string) => Effect.Effect<{ deleted: boolean; body: string } | undefined>;
    readonly mark: (email: string, id: number, read: boolean) => Effect.Effect<boolean>; // false: not theirs
    readonly dismiss: (email: string, id: number) => Effect.Effect<boolean>; // false: not theirs
    // every unread notice of the person (of one issue) read: how many there were
    readonly readAll: (email: string, issue?: string) => Effect.Effect<number>;
    readonly needIssue: (id: string) => Effect.Effect<NeedIssue | undefined>;
    readonly startsOf: (agents: string[]) => Effect.Effect<StartAsk[]>;
  }
>()('agentlab/inbox/InboxNoticesRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const countOf = (where: SQL | undefined): number =>
      db.select({ n: count() }).from(notices).where(where).get()?.n ?? 0;
    return {
      startAsks: (issue) =>
        Effect.sync(
          () => db.select({ start: issues.startState }).from(issues).where(eq(issues.id, issue)).get()?.start === 'ask',
        ),
      unreadAskIssues: (email) =>
        Effect.sync(() =>
          db
            .select({ issue: notices.issue })
            .from(notices)
            .where(and(eq(notices.person, email), eq(notices.read, false), eq(notices.kind, 'ask')))
            .all()
            .map((n) => n.issue),
        ),
      unreadOthers: (email) =>
        Effect.sync(() => countOf(and(eq(notices.person, email), eq(notices.read, false), ne(notices.kind, 'ask')))),
      insert: (values) => Effect.sync(() => db.insert(notices).values(values).returning({ id: notices.id }).get().id),
      followers: (issue) =>
        Effect.sync(() =>
          db
            .select()
            .from(subscribers)
            .where(and(eq(subscribers.issue, issue), eq(subscribers.on, true)))
            .all()
            .map((s) => s.email),
        ),
      newest: (email, limit) =>
        Effect.sync(() =>
          db
            .select()
            .from(notices)
            .where(eq(notices.person, email))
            .orderBy(desc(notices.at), desc(notices.id))
            .limit(limit)
            .all(),
        ),
      shown: (email, since, limit) =>
        Effect.sync(() =>
          db
            .select()
            .from(notices)
            .where(and(eq(notices.person, email), ne(notices.kind, 'ask'), gte(notices.at, since)))
            .orderBy(desc(notices.at), desc(notices.id))
            .limit(limit)
            .all(),
        ),
      comment: (id) =>
        Effect.sync(() =>
          db.select({ deleted: comments.deleted, body: comments.body }).from(comments).where(eq(comments.id, id)).get(),
        ),
      mark: (email, id, read) =>
        Effect.sync(
          () =>
            db
              .update(notices)
              .set({ read })
              .where(and(eq(notices.person, email), eq(notices.id, id)))
              .run().changes > 0,
        ),
      dismiss: (email, id) =>
        Effect.sync(
          () =>
            db
              .delete(notices)
              .where(and(eq(notices.person, email), eq(notices.id, id)))
              .run().changes > 0,
        ),
      readAll: (email, issue) =>
        Effect.sync(() => {
          const where = issue
            ? and(eq(notices.person, email), eq(notices.read, false), eq(notices.issue, issue))
            : and(eq(notices.person, email), eq(notices.read, false));
          const unread = countOf(where);
          db.update(notices).set({ read: true }).where(where).run();
          return unread;
        }),
      needIssue: (id) =>
        Effect.sync(() => {
          const issue = db
            .select({
              number: issues.number,
              linearKey: issueLinear.linearKey,
              title: issues.title,
              board: issues.board,
            })
            .from(issues)
            .leftJoin(issueLinear, eq(issueLinear.issue, issues.id))
            .where(eq(issues.id, id))
            .get();
          const board = issue && db.select({ key: boards.key }).from(boards).where(eq(boards.id, issue.board)).get();
          return issue && board
            ? { number: issue.number, linearKey: issue.linearKey, title: issue.title, board: board.key }
            : undefined;
        }),
      startsOf: (agents) =>
        Effect.sync(() =>
          db
            .select({
              id: issues.id,
              agent: issues.assigneeAgent,
              companion: issues.assigneeCompanion,
              why: issues.startWhy,
              at: issues.startMs,
            })
            .from(issues)
            .where(and(eq(issues.archived, false), eq(issues.startState, 'ask'), inArray(issues.assigneeAgent, agents)))
            .all(),
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
