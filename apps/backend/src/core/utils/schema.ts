// What the features' Drizzle schemas share: a CHECK that a text column holds one of a list.
import { sql } from 'drizzle-orm';
import { check, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';

// A CHECK that a text column holds one of `values` ('' among them when it may be empty).
export const oneOf = (name: string, column: AnySQLiteColumn, values: readonly string[]) =>
  check(
    name,
    sql`${column} in (${sql.join(
      values.map((v) => sql.raw(`'${v}'`)),
      sql`, `,
    )})`,
  );
