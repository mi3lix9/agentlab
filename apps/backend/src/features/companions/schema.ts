// The companion's settings in its companion.db, one row per setting: the one place they are kept (the hub and the
// host change them through the companion's API, `hubCompanion.settings`). version: the change that last wrote it; the newest is the settings' version. The table is made by
// @agentlab/platform/companion's migrations.
import { jsonColumn, jsonValue } from '@agentlab/platform/utils/json-column';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: jsonColumn('value', jsonValue).notNull(),
  version: integer('version').notNull(),
  updatedMs: integer('updated_ms').notNull(),
  by: text('by').notNull().default(''),
});
