// The snoozes table: the Needs-you rows each person put off.
import { and, eq, gt, lte } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { PeopleOwnersRepository } from '@/features/people/index.ts';
import { snoozes } from './schema.ts';

export class InboxRepository extends Context.Service<
  InboxRepository,
  {
    // {row key: until ms} still put off after `after`
    readonly snoozed: (email: string, after: number) => Effect.Effect<Record<string, number>>;
    readonly put: (email: string, key: string, untilMs: number) => Effect.Effect<void>;
    readonly remove: (email: string, key: string) => Effect.Effect<void>;
    // snoozes that ended by `after`
    readonly clearPassed: (after: number) => Effect.Effect<void>;
  }
>()('agentlab/inbox/InboxRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const owners = yield* PeopleOwnersRepository;
    return {
      snoozed: (email, after) =>
        Effect.sync(() =>
          Object.fromEntries(
            db
              .select()
              .from(snoozes)
              .where(and(eq(snoozes.email, email), gt(snoozes.untilMs, after)))
              .all()
              .map((r) => [r.rowKey, r.untilMs]),
          ),
        ),
      put: (email, key, untilMs) =>
        Effect.gen(function* put() {
          yield* owners.ensure(email);
          yield* Effect.sync(() => {
            db.insert(snoozes)
              .values({ email, rowKey: key, untilMs })
              .onConflictDoUpdate({ target: [snoozes.email, snoozes.rowKey], set: { untilMs } })
              .run();
          });
        }),
      remove: (email, key) =>
        Effect.sync(() => {
          db.delete(snoozes)
            .where(and(eq(snoozes.email, email), eq(snoozes.rowKey, key)))
            .run();
        }),
      clearPassed: (after) =>
        Effect.sync(() => {
          db.delete(snoozes).where(lte(snoozes.untilMs, after)).run();
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PeopleOwnersRepository.layer));
}
