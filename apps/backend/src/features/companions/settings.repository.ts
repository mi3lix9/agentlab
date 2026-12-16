// The companion's settings in companion.db: reads and writes, no rules.
import { inArray, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { settings } from './schema.ts';

export interface StoredSettings {
  values: Record<string, unknown>;
  version: number; // the newest change's; 0 before any
}

export class CompanionsSettingsRepository extends Context.Service<
  CompanionsSettingsRepository,
  {
    readonly all: Effect.Effect<StoredSettings>;
    // writes these values and removes these keys as one new version; -> that version
    readonly patch: (
      values: Readonly<Record<string, unknown>>,
      by: string,
      removed?: readonly string[],
    ) => Effect.Effect<number>;
  }
>()('agentlab/companions/CompanionsSettingsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    const newest = () =>
      db
        .select({ v: sql`coalesce(max(${settings.version}), 0)`.mapWith(Number) })
        .from(settings)
        .get()?.v ?? 0;

    const all = Effect.sync((): StoredSettings => ({
      values: Object.fromEntries(
        db
          .select()
          .from(settings)
          .all()
          .map((r) => [r.key, r.value]),
      ),
      version: newest(),
    }));

    const patch = (values: Readonly<Record<string, unknown>>, by: string, removed: readonly string[] = []) =>
      Effect.sync(() =>
        db.transaction((tx) => {
          const version = newest() + 1;
          const updatedMs = Date.now();
          if (removed.length)
            tx.delete(settings)
              .where(inArray(settings.key, [...removed]))
              .run();
          for (const [key, value] of Object.entries(values)) {
            tx.insert(settings)
              .values({ key, value, version, updatedMs, by })
              .onConflictDoUpdate({ target: settings.key, set: { value, version, updatedMs, by } })
              .run();
          }
          return version;
        }),
      );

    return { all, patch };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
