// What the senders have sent or seen (the `sent` table).
import { and, asc, desc, eq, inArray, max } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database, type Db } from '@/core/database.ts';
import { sent } from './schema.ts';

const of = (kind: string, key: string) => and(eq(sent.kind, kind), eq(sent.key, key));

// A kind's keys, oldest first, read through the database or the transaction it is in.
const keysOf = (from: Pick<Db, 'select'>, kind: string) =>
  from
    .select({ key: sent.key })
    .from(sent)
    .where(eq(sent.kind, kind))
    .orderBy(asc(sent.atMs), asc(sent.key))
    .all()
    .map((r) => r.key);

export class PushSentRepository extends Context.Service<
  PushSentRepository,
  {
    readonly at: (kind: string, key: string) => Effect.Effect<number | undefined>;
    readonly keys: (kind: string) => Effect.Effect<string[]>; // oldest first
    readonly newest: (kind: string) => Effect.Effect<number | undefined>;
    readonly put: (kind: string, key: string, atMs: number) => Effect.Effect<void>;
    // the keys of `kind` become these
    readonly replace: (kind: string, keys: readonly string[], atMs: number) => Effect.Effect<void>;
    readonly drop: (kind: string, key: string) => Effect.Effect<void>;
    readonly prune: (kind: string, keep: number) => Effect.Effect<void>; // the newest `keep` stay
  }
>()('agentlab/push/PushSentRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      at: (kind, key) => Effect.sync(() => db.select().from(sent).where(of(kind, key)).get()?.atMs),
      keys: (kind) => Effect.sync(() => keysOf(db, kind)),
      newest: (kind) =>
        Effect.sync(
          () =>
            db
              .select({ at: max(sent.atMs) })
              .from(sent)
              .where(eq(sent.kind, kind))
              .get()?.at ?? undefined,
        ),
      put: (kind, key, atMs) =>
        Effect.sync(() => {
          db.insert(sent)
            .values({ kind, key, atMs })
            .onConflictDoUpdate({ target: [sent.kind, sent.key], set: { atMs } })
            .run();
        }),
      replace: (kind, keys, atMs) =>
        Effect.sync(() => {
          db.transaction((tx) => {
            const had = new Set(keysOf(tx, kind));
            const now = new Set(keys);
            for (const key of had) if (!now.has(key)) tx.delete(sent).where(of(kind, key)).run();
            for (const key of now) if (!had.has(key)) tx.insert(sent).values({ kind, key, atMs }).run();
          });
        }),
      drop: (kind, key) =>
        Effect.sync(() => {
          db.delete(sent).where(of(kind, key)).run();
        }),
      prune: (kind, keep) =>
        Effect.sync(() => {
          const stale = db
            .select({ key: sent.key })
            .from(sent)
            .where(eq(sent.kind, kind))
            .orderBy(desc(sent.atMs), desc(sent.key))
            .offset(keep)
            .limit(-1)
            .all()
            .map((r) => r.key);
          if (stale.length)
            db.delete(sent)
              .where(and(eq(sent.kind, kind), inArray(sent.key, stale)))
              .run();
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
