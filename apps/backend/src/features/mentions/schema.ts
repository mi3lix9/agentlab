// runs.db's mentions: a companion's @mention run, its chat and its machine's snapshot.
import { jsonColumn } from '@agentlab/platform/utils/json-column';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { MENTION_STATES, MentionContext } from './machine.ts';

// A companion's @mention run: its chat, so a reply in the same thread to the same companion goes on there.
export const mentions = sqliteTable(
  'mentions',
  {
    mentionId: text('mention_id').primaryKey(),
    issue: text('issue').notNull(), // Docket's id of the issue (an identifier on a row from before ids)
    root: text('root').notNull(), // the thread's first comment
    companion: text('companion').notNull(), // the handle asked; '' for the agent itself
    thread: text('thread').notNull().default(''),
    state: text('state', { enum: MENTION_STATES }).notNull(), // its machine's (machine.ts)
    context: jsonColumn('context', MentionContext), // ...and its context; null on a row from before
    atMs: integer('at_ms').notNull(),
  },
  (t) => [index('mentions_state').on(t.state), index('mentions_root').on(t.root, t.companion, t.atMs)],
);

export type MentionRow = typeof mentions.$inferSelect;
