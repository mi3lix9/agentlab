// A person's Docket inbox: the notices Docket keeps for them (mentions, replies, assignments, asks, invitations).
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { boards } from '@/features/boards/index.ts';
import { issues } from '@/features/issues/index.ts';

export const notices = sqliteTable(
  'notices',
  {
    id: integer().primaryKey({ autoIncrement: true }),
    person: text().notNull(),
    // an invitation's board; a notice about an issue is on whichever board its issue is now
    board: text().references(() => boards.id, { onDelete: 'cascade' }),
    issue: text().references(() => issues.id, { onDelete: 'cascade' }), // null: about the board (an invitation)
    kind: text().$type<'mention' | 'reply' | 'assigned' | 'ask' | 'invite' | 'status'>().notNull(),
    comment: text().notNull().default(''),
    canceled: integer({ mode: 'boolean' }).notNull().default(false), // a status notice: canceled, else done
    by: text().notNull(),
    at: integer('at_ms').notNull(),
    read: integer({ mode: 'boolean' }).notNull().default(false),
  },
  (t) => [
    index('notices_unread')
      .on(t.person, t.kind)
      .where(sql`${t.read} = 0`), // the unread counts, which the person's badge asks for
    index('notices_person_at').on(t.person, sql`${t.at} desc`, sql`${t.id} desc`), // a person's list, newest first
    index('notices_issue').on(t.issue),
    index('notices_board').on(t.board),
  ],
);
