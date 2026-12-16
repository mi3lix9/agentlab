// A companion asked by @mention, running on the writer's own agent.
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { comments } from '@/features/comments/index.ts';
import { issues } from '@/features/issues/index.ts';

export const mentionRuns = sqliteTable(
  'mention_runs',
  {
    id: text().primaryKey(),
    issue: text()
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    comment: text()
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    root: text()
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    agent: text().notNull(),
    companion: text().notNull(), // '' : the agent itself
    by: text().notNull(), // the person who asked
    state: text().$type<'queued' | 'started' | 'answered' | 'failed'>().notNull(),
    thread: text().notNull().default(''),
    seq: integer().notNull().default(0), // the newest report taken from the agent: an older or repeated one is ignored
    reason: text().notNull().default(''),
    reply: text().notNull().default(''),
    asked: integer().notNull(),
    ended: integer().notNull().default(0),
  },
  (t) => [index('mention_runs_issue').on(t.issue), index('mention_runs_thread').on(t.issue, t.root, t.by, t.asked)],
);

export type MentionViewRow = typeof mentionRuns.$inferSelect;
