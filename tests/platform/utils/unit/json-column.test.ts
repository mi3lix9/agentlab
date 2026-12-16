// A JSON column is parsed by its schema on read and checked by it on write.
import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { jsonColumn, jsonValue } from '@agentlab/platform/utils/json-column';

const Doc = z.object({ name: z.string(), n: z.number().default(1) });
const things = sqliteTable('things', {
  id: text('id').primaryKey(),
  doc: jsonColumn('doc', Doc).notNull(),
  maybe: jsonColumn('maybe', Doc),
  any: jsonColumn('any', jsonValue),
});

function open() {
  const sqlite = new Database(':memory:');
  sqlite.run('create table things (id text primary key, doc text not null, maybe text, any text)');
  return { sqlite, db: drizzle({ client: sqlite }) };
}

test('a value is written as JSON and read back through its schema', () => {
  const { sqlite, db } = open();
  db.insert(things)
    .values({ id: 'a', doc: { name: 'x', n: 2 }, maybe: null, any: [1, { b: null }] })
    .run();
  expect(sqlite.query('select doc, maybe, any from things').get()).toEqual({
    doc: '{"name":"x","n":2}',
    maybe: null,
    any: '[1,{"b":null}]',
  });
  expect(db.select().from(things).where(eq(things.id, 'a')).get()).toEqual({
    id: 'a',
    doc: { name: 'x', n: 2 },
    maybe: null,
    any: [1, { b: null }],
  });
  sqlite.close();
});

test('a write that does not fit the schema is refused and nothing is stored', () => {
  const { sqlite, db } = open();
  const bad = { name: 5 } as unknown as z.output<typeof Doc>;
  const good = { name: 'x', n: 1 };
  expect(() => db.insert(things).values({ id: 'a', doc: bad }).run()).toThrow();
  expect(() => db.insert(things).values({ id: 'b', doc: good, maybe: bad }).run()).toThrow();
  expect(sqlite.query('select count(*) as n from things').get()).toEqual({ n: 0 });
  sqlite.close();
});

test('a row read through its schema gets its defaults, and one that no longer fits throws', () => {
  const { sqlite, db } = open();
  sqlite.run(`insert into things (id, doc) values ('a', '{"name":"x"}'), ('b', '{"name":3}')`);
  expect(db.select().from(things).where(eq(things.id, 'a')).get()?.doc).toEqual({ name: 'x', n: 1 });
  expect(() => db.select().from(things).where(eq(things.id, 'b')).get()).toThrow();
  sqlite.close();
});

test('a free-form document is any JSON value, and undefined is not one', () => {
  expect(jsonValue.safeParse({ a: [1, 'b', null] }).success).toBe(true);
  expect(jsonValue.safeParse('text').success).toBe(true);
  expect(jsonValue.safeParse(undefined).success).toBe(false);
});
