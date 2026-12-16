// runs.db's waits rows: reads and writes only.
import { and, eq, gt, inArray, min } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { waits, type Wait } from './schema.ts';

export type NewWait = typeof waits.$inferInsert;
type State = Wait['state'];

export class WaitsRepository extends Context.Service<
  WaitsRepository,
  {
    readonly get: (t3RunId: string) => Effect.Effect<Wait | undefined>;
    readonly some: (t3RunIds: readonly string[]) => Effect.Effect<Map<string, Wait>>;
    // the waits not over: waiting, or resetting (due, "continue" being said)
    readonly open: () => Effect.Effect<Wait[]>;
    // a new wait; one already kept for that run stays as it is
    readonly add: (wait: NewWait) => Effect.Effect<void>;
    // The only write of a wait's state, for utils/moves.ts: `next` (the machine's move) is given the state the wait is in,
    // and the state it returns is saved, in one transaction (undefined: no such wait). What `next` throws leaves it as it was.
    readonly changeState: (
      t3RunId: string,
      atMs: number,
      next: (state: State) => State,
    ) => Effect.Effect<State | undefined>;
    readonly dueAt: (t3RunId: string, dueMs: number, atMs: number) => Effect.Effect<void>;
    // the soonest due of the waits still waiting after `nowMs`
    readonly nextDue: (nowMs: number) => Effect.Effect<number | undefined>;
  }
>()('agentlab/waits/WaitsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      get: (t3RunId) => Effect.sync(() => db.select().from(waits).where(eq(waits.t3RunId, t3RunId)).get()),
      some: (t3RunIds) =>
        Effect.sync(
          () =>
            new Map(
              db
                .select()
                .from(waits)
                .where(inArray(waits.t3RunId, [...t3RunIds]))
                .all()
                .map((w) => [w.t3RunId, w]),
            ),
        ),
      open: () =>
        Effect.sync(() =>
          db
            .select()
            .from(waits)
            .where(inArray(waits.state, ['waiting', 'resetting']))
            .all(),
        ),
      add: (wait) => Effect.sync(() => db.insert(waits).values(wait).onConflictDoNothing().run()),
      changeState: (t3RunId, atMs, next) =>
        Effect.sync(() =>
          db.transaction((tx) => {
            const row = tx.select().from(waits).where(eq(waits.t3RunId, t3RunId)).get();
            if (!row) return undefined;
            const state = next(row.state);
            tx.update(waits).set({ state, updatedMs: atMs }).where(eq(waits.t3RunId, t3RunId)).run();
            return state;
          }),
        ),
      dueAt: (t3RunId, dueMs, atMs) =>
        Effect.sync(() => db.update(waits).set({ dueMs, updatedMs: atMs }).where(eq(waits.t3RunId, t3RunId)).run()),
      nextDue: (nowMs) =>
        Effect.sync(
          () =>
            db
              .select({ due: min(waits.dueMs) })
              .from(waits)
              .where(and(eq(waits.state, 'waiting'), gt(waits.dueMs, nowMs)))
              .get()?.due ?? undefined,
        ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
