// A person's snoozed Needs-you rows: out of their inbox until `until_ms`, still waiting (the counts keep them).
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { rowOwners } from '@/features/people/index.ts';

export const snoozes = sqliteTable(
  'snoozes',
  {
    email: text('email')
      .notNull()
      .references(() => rowOwners.email, { onDelete: 'cascade' }),
    rowKey: text('row_key').notNull(),
    untilMs: integer('until_ms').notNull(),
  },
  (t) => [primaryKey({ columns: [t.email, t.rowKey] }), index('snoozes_until').on(t.untilMs)],
);
