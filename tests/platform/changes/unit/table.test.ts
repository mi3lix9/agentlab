import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { ChangeEvent } from '@agentlab/core/changes';
import { Effect, PubSub } from 'effect';
import {
  KEEP,
  openFeed,
  record,
  unwatch,
  watch,
  type FeedApi,
  type Watch,
} from '#packages/platform/src/changes/table.ts';

const WATCHES: Watch[] = [
  { table: 'boards', topic: 'board', id: (row) => `${row}.id`, ignore: ['synced'] },
  { table: 'items', topic: 'issue', id: (row) => `${row}.id` },
  { table: 'items', topic: 'board', id: (row) => `${row}.board` },
  { table: 'notes', topic: 'issue', id: (row) => `(select item from parents where id = ${row}.parent)` },
];

function database(): Database {
  const db = new Database(':memory:', { strict: true });
  db.run(
    'create table changes (seq integer primary key autoincrement, topic text not null, id text not null, at_ms integer not null)',
  );
  db.run("create table boards (id text primary key, name text not null, synced text not null default '')");
  db.run('create table items (id text primary key, board text not null, title text not null)');
  db.run('create table parents (id text primary key, item text not null)');
  db.run('create table notes (parent text not null, body text not null)');
  watch(db, WATCHES);
  return db;
}

const open: { db: Database | undefined; feed: FeedApi | undefined } = { db: undefined, feed: undefined };
afterEach(() => {
  open.feed?.close();
  open.db?.close();
  open.db = undefined;
  open.feed = undefined;
});

function setup() {
  const db = database();
  const feed = openFeed(db);
  Object.assign(open, { db, feed });
  return { db, feed };
}

const since = (feed: FeedApi, after: number) => Effect.runSync(feed.since(after));

describe('the triggers', () => {
  test('an insert, a change and a delete of a watched row are each a change of its topic', () => {
    const { db, feed } = setup();
    db.run("insert into boards (id, name) values ('b1', 'Eng')");
    db.run("insert into items (id, board, title) values ('i1', 'b1', 'Ship')");
    db.run("update items set title = 'Ship it' where id = 'i1'");
    db.run("delete from boards where id = 'b1'");
    expect(since(feed, 0)).toEqual({
      seq: 6,
      items: [
        { topic: 'board', id: 'b1' },
        { topic: 'issue', id: 'i1' },
      ],
      reset: false,
    });
    expect(since(feed, 4).items).toEqual([
      { topic: 'issue', id: 'i1' },
      { topic: 'board', id: 'b1' },
    ]);
  });

  test('a write that changes nothing people see, or only an ignored column, is no change', () => {
    const { db, feed } = setup();
    db.run("insert into boards (id, name) values ('b1', 'Eng')");
    const seq = Effect.runSync(feed.seq);
    db.run("update boards set name = 'Eng' where id = 'b1'");
    db.run("update boards set synced = 'now' where id = 'b1'");
    expect(Effect.runSync(feed.seq)).toBe(seq);
    db.run("update boards set name = 'Engineering', synced = 'later' where id = 'b1'");
    expect(Effect.runSync(feed.seq)).toBe(seq + 1);
  });

  test('a row that moves changes both things, and an id read through another table is found', () => {
    const { db, feed } = setup();
    db.run("insert into items (id, board, title) values ('i1', 'b1', 'Ship')");
    const seq = Effect.runSync(feed.seq);
    db.run("update items set board = 'b2' where id = 'i1'");
    const moved = since(feed, seq).items.map((c) => `${c.topic}:${c.id}`);
    expect(moved.toSorted()).toEqual(['board:b1', 'board:b2', 'issue:i1']); // each table's triggers run in any order
    db.run("insert into parents (id, item) values ('p1', 'i1')");
    const before = Effect.runSync(feed.seq);
    db.run("insert into notes (parent, body) values ('p1', 'hi'), ('gone', 'orphan')");
    expect(since(feed, before).items).toEqual([
      { topic: 'issue', id: 'i1' },
      { topic: 'issue', id: '' },
    ]);
  });

  test('a rolled-back change leaves no row, and a recorded one needs no watched table', () => {
    const { db, feed } = setup();
    expect(() =>
      db.transaction(() => {
        db.run("insert into boards (id, name) values ('b1', 'Eng')");
        throw new Error('no');
      })(),
    ).toThrow('no');
    expect(Effect.runSync(feed.seq)).toBe(0);
    record(db, 'jobs', 'agent-a');
    expect(since(feed, 0).items).toEqual([{ topic: 'jobs', id: 'agent-a' }]);
  });

  test('unwatch drops every trigger, and watching again replaces them', () => {
    const { db } = setup();
    const count = () =>
      (db.query("select count(*) as n from sqlite_master where type = 'trigger'").get() as { n: number }).n;
    const made = count();
    expect(made).toBe(WATCHES.length * 3 + 1);
    watch(db, WATCHES);
    expect(count()).toBe(made);
    unwatch(db);
    expect(count()).toBe(0);
  });
});

describe('reading the feed', () => {
  test('a reader behind what is kept, or ahead of it, starts over', () => {
    const { db, feed } = setup();
    for (let i = 0; i < KEEP + 1000; i++) record(db, 'issue', `i${i}`);
    const oldest = (db.query('select min(seq) as seq from changes').get() as { seq: number }).seq;
    expect(oldest).toBe(1001);
    expect(since(feed, 0)).toEqual({ seq: KEEP + 1000, items: [], reset: true });
    expect(since(feed, 1000).reset).toBe(false);
    expect(since(feed, KEEP + 1000)).toEqual({ seq: KEEP + 1000, items: [], reset: false });
    expect(since(feed, KEEP + 2000).reset).toBe(true);
  });

  test('new rows reach a subscriber once their transaction commits, in order', async () => {
    const { db, feed } = setup();
    const got: ChangeEvent[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* follow() {
          const live = yield* feed.subscribe;
          db.run('begin immediate');
          record(db, 'issue', 'i1');
          yield* Effect.sleep('30 millis');
          expect(Effect.runSync(feed.seq)).toBe(0); // not committed: not read
          db.run('commit');
          record(db, 'issue', 'i2');
          got.push(yield* PubSub.take(live), yield* PubSub.take(live));
        }),
      ),
    );
    expect(got.map((e) => [e.seq, e.id])).toEqual([
      [1, 'i1'],
      [2, 'i2'],
    ]);
    expect(got[0]?.at).toBeGreaterThan(0);
  });
});
