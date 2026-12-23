// The usage wait's machine, model-based: one walk from a new wait records, for every state it reaches, which events it
// takes and where they end; the tests then read that table. moveWait() saves what the machine says and nothing
// else, so a settled wait is never overwritten.
import { afterEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { Effect } from 'effect';
import { IllegalStateError, restore, statesOf } from '@agentlab/platform/utils/machine';
import { Database, MIGRATIONS, type Db } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';
import {
  isOpen,
  moveWait,
  waitMachine,
  WAIT_STATES,
  waits,
  WaitsRepository,
  type WaitEvent,
} from '#backend/src/features/waits/index.ts';
import { initialTransition, transition } from 'xstate';

const EVENTS: WaitEvent[] = [{ type: 'due' }, { type: 'continued' }, { type: 'dropped' }];

type Table = Record<string, Record<string, string | null>>;

// Every state reachable from a new wait, once each: the state each event ends in, or null where the state refuses it.
function walk(): { table: Table; order: string[] } {
  const table: Table = {};
  const order: string[] = [];
  const queue = [initialTransition(waitMachine)[0]];
  for (let at = queue.shift(); at; at = queue.shift()) {
    const state = String(at.value);
    if (state in table) continue;
    order.push(state);
    table[state] = {};
    for (const event of EVENTS) {
      if (!at.can(event)) {
        table[state][event.type] = null;
        continue;
      }
      const next = transition(waitMachine, at, event)[0];
      table[state][event.type] = String(next.value);
      queue.push(next);
    }
  }
  return { table, order };
}

const { table, order } = walk();

describe('the wait machine', () => {
  test('reaches every state it names, and the column holds exactly those', () => {
    expect(order[0]).toBe('waiting');
    expect([...order].sort()).toEqual(['cancelled', 'resetting', 'resumed', 'waiting']);
    expect([...order].sort()).toEqual([...statesOf(waitMachine)].sort());
    expect([...WAIT_STATES].sort()).toEqual(['cancelled', 'resetting', 'resumed', 'waiting']);
  });

  test('takes each event only where the lifecycle allows it', () => {
    expect(table).toEqual({
      waiting: { due: 'resetting', continued: null, dropped: 'cancelled' },
      resetting: { due: null, continued: 'resumed', dropped: 'cancelled' },
      resumed: { due: null, continued: null, dropped: null },
      cancelled: { due: null, continued: null, dropped: null },
    });
  });

  test('a wait that is over takes nothing, and a wait is open exactly until then', () => {
    for (const state of order) {
      const over = EVENTS.every((e) => table[state]?.[e.type] === null);
      expect(isOpen(state as (typeof WAIT_STATES)[number])).toBe(!over);
    }
  });

  test('"continue" is taken only by a wait that was due, and only a taken one is resumed', () => {
    expect(order.filter((s) => table[s]?.['continued'] !== null)).toEqual(['resetting']);
    expect(order.filter((s) => Object.values(table).some((row) => row['continued'] === s))).toEqual(['resumed']);
  });

  test('every stored state restores, and anything else is refused', () => {
    for (const state of WAIT_STATES) expect(String(restore(waitMachine, state).value)).toBe(state);
    for (const old of ['sent', 'dropped', '', null]) expect(() => restore(waitMachine, old)).toThrow(IllegalStateError);
  });
});

describe('the repository moves a wait only through its machine', () => {
  const closers: (() => void)[] = [];
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  function repo(): { db: Db; move: (run: string, event: WaitEvent, atMs?: number) => string | undefined } {
    const { db, close } = openMigrated(':memory:', MIGRATIONS.accounts);
    closers.push(close);
    const service = Effect.runSync(
      Effect.service(WaitsRepository).pipe(Effect.provide(WaitsRepository.layer), Effect.provide(Database.layer(db))),
    );
    return { db, move: (run, event, atMs = 5) => Effect.runSync(moveWait(service, run, event, atMs)) };
  }
  const add = (db: Db, run: string) =>
    db
      .insert(waits)
      .values({ t3RunId: run, threadId: `t-${run}`, stoppedMs: 1, dueMs: 2, updatedMs: 3 })
      .run();
  const read = (db: Db, run: string) => db.select().from(waits).where(eq(waits.t3RunId, run)).get();

  test('writes the state the machine ends in, and when', () => {
    const { db, move } = repo();
    add(db, 'r1');
    expect(move('r1', { type: 'due' }, 10)).toBe('resetting');
    expect(move('r1', { type: 'continued' }, 20)).toBe('resumed');
    expect(read(db, 'r1')).toMatchObject({ state: 'resumed', updatedMs: 20, dueMs: 2 });
  });

  test('refuses a move the state does not take, and leaves the wait as it was', () => {
    const { db, move } = repo();
    add(db, 'r1');
    add(db, 'r2');
    expect(() => move('r1', { type: 'continued' })).toThrow(IllegalStateError);
    expect(read(db, 'r1')).toMatchObject({ state: 'waiting', updatedMs: 3 });
    expect(move('r2', { type: 'dropped' }, 7)).toBe('cancelled');
    for (const event of EVENTS) expect(() => move('r2', event, 9)).toThrow(IllegalStateError);
    expect(read(db, 'r2')).toMatchObject({ state: 'cancelled', updatedMs: 7 });
  });

  test('a wait that is not there is not moved', () => {
    const { move } = repo();
    expect(move('nope', { type: 'due' })).toBeUndefined();
  });
});
