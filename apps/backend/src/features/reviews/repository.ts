// runs.db's handovers rows: reads and writes only.
import { and, desc, eq, gte, inArray, isNull, or } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import type { HandoverState } from './handover.machine.ts';
import { handovers, type Handover, type NewHandover } from './schema.ts';

export interface Open {
  id: string;
  state: HandoverState;
  runId: string;
}

export class ReviewsRepository extends Context.Service<
  ReviewsRepository,
  {
    readonly get: (id: string) => Effect.Effect<Handover | undefined>;
    // a new hand-over; one made already stays as it is
    readonly add: (row: NewHandover) => Effect.Effect<void>;
    readonly update: (id: string, change: Partial<NewHandover>) => Effect.Effect<void>;
    readonly dropWithdrawn: (runId: string) => Effect.Effect<void>;
    readonly openOf: (runId: string) => Effect.Effect<{ id: string; state: HandoverState }[]>;
    // the companion's finished review of the PR at that head, the latest first
    readonly reviewedAt: (repo: string, number: number, head: string) => Effect.Effect<Handover | undefined>;
    // what the companion may see: the open ones, its own taken ones (and any taken before takers were kept), and its
    // own withdrawn since `sinceMs`
    readonly listedFor: (taker: string, sinceMs: number) => Effect.Effect<Handover[]>;
    readonly openAll: () => Effect.Effect<Open[]>;
    readonly all: () => Effect.Effect<Handover[]>;
  }
>()('agentlab/reviews/ReviewsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      get: (id) => Effect.sync(() => db.select().from(handovers).where(eq(handovers.id, id)).get()),
      add: (row) => Effect.sync(() => db.insert(handovers).values(row).onConflictDoNothing().run()),
      update: (id, change) => Effect.sync(() => db.update(handovers).set(change).where(eq(handovers.id, id)).run()),
      dropWithdrawn: (runId) =>
        Effect.sync(() =>
          db
            .delete(handovers)
            .where(and(eq(handovers.runId, runId), eq(handovers.state, 'withdrawn')))
            .run(),
        ),
      openOf: (runId) =>
        Effect.sync(() =>
          db
            .select({ id: handovers.id, state: handovers.state })
            .from(handovers)
            .where(and(eq(handovers.runId, runId), inArray(handovers.state, ['open', 'taken'])))
            .all(),
        ),
      reviewedAt: (repo, number, head) =>
        Effect.sync(() =>
          db
            .select()
            .from(handovers)
            .where(
              and(
                eq(handovers.repo, repo),
                eq(handovers.number, number),
                eq(handovers.head, head),
                eq(handovers.state, 'done'),
                inArray(handovers.verdict, ['approve', 'changes']),
              ),
            )
            .orderBy(desc(handovers.answeredMs))
            .get(),
        ),
      listedFor: (taker, sinceMs) =>
        Effect.sync(() => {
          const mineOrAnyone = or(isNull(handovers.taker), eq(handovers.taker, taker));
          return db
            .select()
            .from(handovers)
            .where(
              or(
                eq(handovers.state, 'open'),
                and(eq(handovers.state, 'taken'), mineOrAnyone),
                and(eq(handovers.state, 'withdrawn'), mineOrAnyone, gte(handovers.answeredMs, sinceMs)),
              ),
            )
            .all();
        }),
      openAll: () =>
        Effect.sync(() =>
          db
            .select({ id: handovers.id, state: handovers.state, runId: handovers.runId })
            .from(handovers)
            .where(inArray(handovers.state, ['open', 'taken']))
            .all(),
        ),
      all: () => Effect.sync(() => db.select().from(handovers).all()),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
