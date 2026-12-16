// The one-time move of the times the companion's JSON kept in seconds to ms (times.ts): only the named paths and only
// numbers, nothing else touched, a copy kept first, done once.
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { TIMES_STEP, moveTimesToMs } from '#packages/platform/src/companion/times.ts';

const open: Database[] = [];
afterEach(() => {
  for (const c of open.splice(0)) c.close();
});

function database(): Database {
  const client = new Database(':memory:');
  open.push(client);
  client.run('create table meta (key text primary key, value text not null, at_ms integer not null)');
  client.run('create table tasks (id text primary key, audit text, turn text, phases text, line text, mirror text)');
  client.run('create table ledger_items (id text primary key, history text, post text, poll text, change text)');
  client.run('create table pulls (id text primary key, review text)');
  client.run('create table store (key text primary key, value text not null, updated_ms integer)');
  return client;
}

const json = (client: Database, sql: string, ...args: string[]): unknown =>
  JSON.parse((client.query(sql).get(...args) as { v: string }).v);

describe('moveTimesToMs', () => {
  test('moves the named numbers to ms and leaves every other value as it was', () => {
    const client = database();
    client.query('insert into tasks (id, audit, turn, phases, line, mirror) values (?, ?, ?, ?, ?, ?)').run(
      't1',
      JSON.stringify({ by: 'U1', at: 1_700_000_000.25 }),
      JSON.stringify({ n: 3, state: 'ended', at: 1_700_000_100, ended: 1_700_000_160.5 }),
      JSON.stringify([
        ['working', 1_700_000_000],
        ['done', 1_700_000_050],
      ]),
      JSON.stringify({ ch: 'C1', ts: '1700000000.000100', since: 1_700_000_001 }),
      JSON.stringify({
        since: '2026-12-01T10:00:00Z',
        latest: 1_700_000_200,
        posted: [1_700_000_010, 1_700_000_020],
        copies: { '1700000000.000100': { sig: 'abc', seen_at: 1_700_000_030 } },
      }),
    );
    client
      .query('insert into ledger_items (id, history, post, poll, change) values (?, ?, ?, ?, ?)')
      .run(
        'i1',
        JSON.stringify([['received', 1_700_000_000, 'note']]),
        JSON.stringify({ poll: { closes: 1_700_086_400 }, text: 'hi' }),
        JSON.stringify({ closes: 1_700_086_400, question: 'Lunch?' }),
        JSON.stringify({ closes: 1_700_086_400 }),
      );
    client
      .query('insert into store (key, value) values (?, ?)')
      .run('polls', JSON.stringify({ p1: { closes: 1_700_000_000, closed: 0 } }));
    client.query('insert into store (key, value) values (?, ?)').run('_invite_check', '1700000000.5');
    client.query('insert into store (key, value) values (?, ?)').run('other', JSON.stringify({ at: 1_700_000_000 }));

    const moved = moveTimesToMs(client, () => {});

    expect(moved?.values).toBe(17);
    expect(json(client, "select audit v from tasks where id = 't1'")).toEqual({ by: 'U1', at: 1_700_000_000_250 });
    expect(json(client, "select turn v from tasks where id = 't1'")).toEqual({
      n: 3,
      state: 'ended',
      at: 1_700_000_100_000,
      ended: 1_700_000_160_500,
    });
    expect(json(client, "select phases v from tasks where id = 't1'")).toEqual([
      ['working', 1_700_000_000_000],
      ['done', 1_700_000_050_000],
    ]);
    expect(json(client, "select line v from tasks where id = 't1'")).toEqual({
      ch: 'C1',
      ts: '1700000000.000100',
      since: 1_700_000_001_000,
    });
    expect(json(client, "select mirror v from tasks where id = 't1'")).toEqual({
      since: '2026-12-01T10:00:00Z',
      latest: 1_700_000_200_000,
      posted: [1_700_000_010_000, 1_700_000_020_000],
      copies: { '1700000000.000100': { sig: 'abc', seen_at: 1_700_000_030_000 } },
    });
    expect(json(client, "select history v from ledger_items where id = 'i1'")).toEqual([
      ['received', 1_700_000_000_000, 'note'],
    ]);
    expect(json(client, "select post v from ledger_items where id = 'i1'")).toEqual({
      poll: { closes: 1_700_086_400_000 },
      text: 'hi',
    });
    expect(json(client, "select poll v from ledger_items where id = 'i1'")).toEqual({
      closes: 1_700_086_400_000,
      question: 'Lunch?',
    });
    expect(json(client, "select value v from store where key = 'polls'")).toEqual({
      p1: { closes: 1_700_000_000_000, closed: 0 },
    });
    expect(json(client, "select value v from store where key = '_invite_check'")).toBe(1_700_000_000_500);
    expect(json(client, "select value v from store where key = 'other'")).toEqual({ at: 1_700_000_000 });
  });

  test('keeps a copy first, records the step, and a second run changes nothing', () => {
    const client = database();
    client.query('insert into tasks (id, turn) values (?, ?)').run('t1', JSON.stringify({ at: 5 }));
    let copies = 0;

    expect(moveTimesToMs(client, () => (copies += 1), 99)).toEqual({ rows: 1, values: 1 });
    expect(copies).toBe(1);
    expect(client.query('select value, at_ms from meta where key = ?').get(TIMES_STEP)).toEqual({
      value: JSON.stringify({ rows: 1, values: 1 }),
      at_ms: 99,
    });

    expect(moveTimesToMs(client, () => (copies += 1))).toBeNull();
    expect(copies).toBe(1);
    expect(json(client, "select turn v from tasks where id = 't1'")).toEqual({ at: 5000 });
  });

  test('a value that is not a number at a named path stays as it is', () => {
    const client = database();
    client.query('insert into tasks (id, turn) values (?, ?)').run('t1', JSON.stringify({ at: '12', ended: null }));

    expect(moveTimesToMs(client, () => {})).toEqual({ rows: 1, values: 0 });
    expect(json(client, "select turn v from tasks where id = 't1'")).toEqual({ at: '12', ended: null });
  });
});
