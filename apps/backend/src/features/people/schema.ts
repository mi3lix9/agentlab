// What hub.db's features share: the people its rows are about (their real email, lower-cased) and the record of the
// one-time imports from the files an older hub kept. Docket's own people (with handles) are another table, in its database.
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const rowOwners = sqliteTable('row_owners', {
  email: text('email').primaryKey(),
});

// Each import of an old file, once done: `step` names it ('import:push/ada.json'), `at_ms` is when.
export const imports = sqliteTable('imports', {
  step: text('step').primaryKey(),
  atMs: integer('at_ms').notNull(),
});
