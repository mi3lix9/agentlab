// The chats that make QA kits, in runs.db: the last one of each repository, so a restart knows what it was doing.
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { QA_KIT_RUNS } from '@agentlab/core/qa-kits';

export const qaKitRuns = sqliteTable('qa_kit_runs', {
  repo: text('repo').primaryKey(), // owner/name
  project: text('project').notNull(), // the repository's folder
  thread: text('thread').notNull().default(''), // '' while the chat is being started
  state: text('state', { enum: QA_KIT_RUNS }).notNull(),
  why: text('why').notNull().default(''), // why it failed
  startedMs: integer('started_ms').notNull(),
});
