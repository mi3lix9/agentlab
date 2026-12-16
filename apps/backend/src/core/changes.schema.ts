// What changed, for the hub (@agentlab/platform/changes): written by the triggers core/utils/feed.ts makes, in the same
// transaction as the change, and trimmed to the newest rows by one of them. `seq` only grows; a reader keeps the last it saw.
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const changes = sqliteTable('changes', {
  seq: integer().primaryKey({ autoIncrement: true }),
  topic: text().notNull(),
  id: text().notNull(),
  atMs: integer('at_ms').notNull(),
});
