// channels.db's store: the rows a channel's transport keeps (each under its adapter's storeKeys prefix).
import { and, eq, inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { store } from './schema.ts';

export class ChannelsStoreRepository extends Context.Service<
  ChannelsStoreRepository,
  {
    readonly all: (channel: string) => Record<string, unknown>;
    readonly put: (channel: string, values: Readonly<Record<string, unknown>>) => void;
    readonly remove: (channel: string, keys: readonly string[]) => void;
  }
>()('agentlab/channels/ChannelsStoreRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      all: (channel) =>
        Object.fromEntries(
          db
            .select()
            .from(store)
            .where(eq(store.channelId, channel))
            .all()
            .map((r) => [r.key, r.value]),
        ),
      put: (channelId, values) => {
        db.transaction((tx) => {
          for (const [key, value] of Object.entries(values))
            tx.insert(store)
              .values({ channelId, key, value })
              .onConflictDoUpdate({ target: [store.channelId, store.key], set: { value } })
              .run();
        });
      },
      remove: (channel, keys) => {
        if (!keys.length) return;
        db.delete(store)
          .where(and(eq(store.channelId, channel), inArray(store.key, [...keys])))
          .run();
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
