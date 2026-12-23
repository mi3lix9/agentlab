// A hand-over whose run is over since is withdrawn, the others stay: ReviewsRunService with the runs' answer stood in by RunStages.
import { afterEach, expect, test } from 'bun:test';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { handovers } from '#tests/support/accounts/tables.ts';
import { ReviewsRunService, RunStages } from '#backend/src/features/reviews/index.ts';
import { Database, MIGRATIONS } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';

const closers: (() => void)[] = [];
afterEach(() => {
  while (closers.length) closers.pop()?.();
});

function handedOver(over: ReadonlySet<string>) {
  const { db, close } = openMigrated(':memory:', MIGRATIONS.accounts);
  closers.push(close);
  const stages = Layer.succeed(RunStages, { over: (runId) => Effect.succeed(over.has(runId)) });
  const layer = ReviewsRunService.layer.pipe(Layer.provide(stages), Layer.provide(Layer.succeed(Database, db)));
  const runtime = ManagedRuntime.make(layer);
  closers.push(() => void runtime.dispose());
  const add = (id: string, runId: string, state: 'open' | 'taken' | 'done') =>
    db.insert(handovers).values({ id, runId, kind: 'review', repo: 'o/r', number: 1, state, createdMs: 1000 }).run();
  return { db, runtime, add };
}

test('the hand-overs of a run that is over are withdrawn, those of a run going on are not', async () => {
  const { db, runtime, add } = handedOver(new Set(['ended']));
  add('a', 'ended', 'open');
  add('b', 'ended', 'taken');
  add('c', 'going', 'open');
  await runtime.runPromise(Effect.flatMap(Effect.service(ReviewsRunService), (r) => r.withdrawStranded(2000)));
  const states = Object.fromEntries(
    db
      .select()
      .from(handovers)
      .all()
      .map((h) => [h.id, h.state]),
  );
  expect(states).toEqual({ a: 'withdrawn', b: 'withdrawn', c: 'open' });
});

test('an answered hand-over is left as it is', async () => {
  const { db, runtime, add } = handedOver(new Set(['ended']));
  add('d', 'ended', 'done');
  await runtime.runPromise(Effect.flatMap(Effect.service(ReviewsRunService), (r) => r.withdrawStranded(2000)));
  expect(db.select().from(handovers).get()?.state).toBe('done');
});
