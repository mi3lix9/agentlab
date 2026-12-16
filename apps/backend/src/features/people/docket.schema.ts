// Docket's people: each of the cluster's people with the handle and name they have there.
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const people = sqliteTable('people', {
  email: text().primaryKey(),
  handle: text().notNull().unique(),
  name: text().notNull(),
  handleSet: integer({ mode: 'boolean' }).notNull().default(false), // chosen by the person: kept over the default
});
