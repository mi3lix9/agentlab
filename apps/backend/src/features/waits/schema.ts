// runs.db's waits: a chat a usage limit stopped, waiting for the limit to reset. The wait is kept here; its resume job
// is only its timer, so a cancelled nudge never ends the wait.
import { check, index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { oneOf } from '@agentlab/platform/db';
import { WAIT_STATES } from './machine.ts';

export const waits = sqliteTable(
  'waits',
  {
    t3RunId: text('t3_run_id').primaryKey(), // the T3 run the limit stopped: one wait each
    threadId: text('thread_id').notNull(),
    stoppedMs: integer('stopped_ms').notNull(),
    resetsMs: integer('resets_ms'), // when the limit resets, when anything said
    dueMs: integer('due_ms').notNull(), // when "continue" goes: after the reset, or now when someone asked
    state: text('state', { enum: WAIT_STATES }).notNull().default('waiting'), // its machine's (machine.ts)
    updatedMs: integer('updated_ms').notNull(),
  },
  (t) => [
    index('waits_due').on(t.state, t.dueMs),
    index('waits_thread').on(t.threadId),
    check('waits_state', oneOf('state', WAIT_STATES)),
  ],
);

export type Wait = typeof waits.$inferSelect;
