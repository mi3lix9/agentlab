// What the page shows: each item's mode, keyed by the id of what it is about ('agent:<id>', 'companion:<id>') or the
// name of a part of the page; and whether the hub is presenting (one row).
import { sql } from 'drizzle-orm';
import { check, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { oneOf } from '@agentlab/platform/db';
import { MODES } from './utils/items.ts';

export const display = sqliteTable(
  'display',
  {
    key: text('key').primaryKey(),
    mode: text('mode', { enum: MODES }).notNull(),
  },
  () => [check('display_mode', oneOf('mode', MODES))],
);

export const displayState = sqliteTable(
  'display_state',
  {
    id: integer('id').primaryKey(),
    presenting: integer('presenting', { mode: 'boolean' }).notNull().default(false),
  },
  () => [check('display_state_one', sql`"id" = 1`)],
);
