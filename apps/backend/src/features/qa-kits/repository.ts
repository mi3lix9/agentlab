// runs.db's QA kit runs: reads and writes only.
import { eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { qaKitRuns } from './schema.ts';

export type QaKitRun = typeof qaKitRuns.$inferSelect;

export class QaKitsRepository extends Context.Service<
  QaKitsRepository,
  {
    readonly get: (repo: string) => Effect.Effect<QaKitRun | undefined>;
    readonly making: () => Effect.Effect<QaKitRun[]>;
    // a repository's last run replaces the one before
    readonly put: (run: QaKitRun) => Effect.Effect<void>;
    // written only while it is still the run that started at `startedMs`: a late answer never touches a newer one
    readonly update: (
      repo: string,
      startedMs: number,
      change: Partial<Pick<QaKitRun, 'thread' | 'state' | 'why'>>,
    ) => Effect.Effect<void>;
  }
>()('agentlab/qa-kits/QaKitsRepository') {
  static readonly make = Effect.gen(function* make() {
    const db = yield* Database;
    const get = (repo: string) => Effect.sync(() => db.select().from(qaKitRuns).where(eq(qaKitRuns.repo, repo)).get());
    const put = (run: QaKitRun) =>
      Effect.sync(
        () => void db.insert(qaKitRuns).values(run).onConflictDoUpdate({ target: qaKitRuns.repo, set: run }).run(),
      );
    return {
      get,
      put,
      making: () => Effect.sync(() => db.select().from(qaKitRuns).where(eq(qaKitRuns.state, 'making')).all()),
      update: (repo: string, startedMs: number, change: Partial<Pick<QaKitRun, 'thread' | 'state' | 'why'>>) =>
        Effect.gen(function* update() {
          const run = yield* get(repo);
          if (run?.startedMs === startedMs) yield* put({ ...run, ...change });
        }),
    };
  });

  static readonly layer = Layer.effect(this, this.make);
}
