// The posts feature's tables in companion.db (kept by the companion, read by the hub): the polls it runs, each with its
// options and the people who voted for each. A column of the POLL_FIELDS list of @agentlab/platform/companion holds a
// poll's field; the migrations make the tables, which these describe.
import { foreignKey, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const polls = sqliteTable('polls', {
  id: text('id').primaryKey(),
  task: text('task').notNull(),
  open: integer('open', { mode: 'boolean' }).notNull(),
  closes: integer('closes_ms'),
  updated: integer('updated_ms'),
  closed_ms: integer('closed_ms'), // POLL_FIELDS' (columns.ts)
  question: text('question'),
  channel: text('channel'),
  link: text('link'),
  multiple: integer('multiple'),
});

// A poll's option, in the order it was asked, with the votes it has.
export const pollOptions = sqliteTable(
  'poll_options',
  {
    pollId: text('poll_id')
      .notNull()
      .references(() => polls.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    label: text('label').notNull(),
    votes: integer('votes').notNull(),
  },
  (t) => [primaryKey({ columns: [t.pollId, t.position] })],
);

// Who voted for an option: the name and avatar the poll shows.
export const pollVoters = sqliteTable(
  'poll_voters',
  {
    pollId: text('poll_id').notNull(),
    option: integer('option').notNull(),
    position: integer('position').notNull(),
    name: text('name').notNull(),
    avatar: text('avatar').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.pollId, t.option, t.position] }),
    foreignKey({ columns: [t.pollId, t.option], foreignColumns: [pollOptions.pollId, pollOptions.position] }).onDelete(
      'cascade',
    ),
  ],
);

export type PollInsert = typeof polls.$inferInsert;
