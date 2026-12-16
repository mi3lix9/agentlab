// An issue's comments and the reactions on them.
import { Actor } from '@agentlab/core/docket-model';
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { issues } from '@/features/issues/index.ts';

export const CommentAuthor = z.union([
  Actor,
  z.object({ kind: z.literal('linear'), id: z.string(), name: z.string() }),
]);
export type CommentAuthor = z.infer<typeof CommentAuthor>;

export const comments = sqliteTable(
  'comments',
  {
    id: text().primaryKey(),
    issue: text()
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    parent: text().notNull().default(''), // the thread's first comment ('' : it starts one); one level
    body: text().notNull(),
    author: jsonColumn('author', CommentAuthor).notNull(),
    // what the author says, read out of it for queries: an agent's comment is found by these
    authorKind: text('author_kind').generatedAlwaysAs(sql`json_extract(author, '$.kind')`, { mode: 'virtual' }),
    authorAgent: text('author_agent').generatedAlwaysAs(sql`json_extract(author, '$.agent')`, { mode: 'virtual' }),
    authorCompanion: text('author_companion').generatedAlwaysAs(
      sql`coalesce(json_extract(author, '$.companion'), '')`,
      {
        mode: 'virtual',
      },
    ),
    created: integer('created_ms').notNull(),
    edited: integer('edited_ms').notNull().default(0),
    deleted: integer({ mode: 'boolean' }).notNull().default(false),
    mentions: jsonColumn('mentions', z.array(z.string())).notNull(),
    linearId: text().notNull().default(''),
    linearPending: text().$type<'' | 'update' | 'delete'>().notNull().default(''), // a change Linear lacks yet
    shared: integer({ mode: 'boolean' }).notNull().default(false), // an agent's words its owner sent to Linear
    resolved: integer('resolved_ms').notNull().default(0), // when its thread was resolved (0 : open); on a thread's first comment
    resolvedBy: text().notNull().default(''), // who resolved it, an actor key
    linearResolved: integer({ mode: 'boolean' }).notNull().default(false), // the thread as Linear has it, last seen or sent
  },
  (t) => [
    index('comments_issue').on(t.issue, t.created),
    index('comments_parent').on(t.issue, t.parent),
    index('comments_linear').on(t.linearId),
  ],
);

export const reactions = sqliteTable(
  'reactions',
  {
    comment: text()
      .notNull()
      .references(() => comments.id, { onDelete: 'cascade' }),
    emoji: text().notNull(),
    who: text().notNull(),
    name: text().notNull(),
  },
  (t) => [primaryKey({ columns: [t.comment, t.emoji, t.who] })],
);
