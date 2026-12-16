// runs.db's mentions rows: reads and writes only.
import { and, desc, eq, inArray, ne } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { mentions, type MentionRow } from './schema.ts';

export type NewMention = typeof mentions.$inferInsert;

export class MentionsRepository extends Context.Service<
  MentionsRepository,
  {
    readonly get: (mentionId: string) => Effect.Effect<MentionRow | undefined>;
    // a new mention; one noted already stays as it is
    readonly add: (row: NewMention) => Effect.Effect<void>;
    readonly update: (mentionId: string, change: Partial<NewMention>) => Effect.Effect<void>;
    // the mentions whose chat is at work now
    readonly atWork: () => Effect.Effect<number>;
    // the chat this companion already has in the thread, from another mention (the newest)
    readonly threadOf: (root: string, companion: string, except: string) => Effect.Effect<string | undefined>;
  }
>()('agentlab/mentions/MentionsRepository') {
  static readonly make = Effect.gen(function* make() {
    const db = yield* Database;
    return {
      get: (mentionId) => Effect.sync(() => db.select().from(mentions).where(eq(mentions.mentionId, mentionId)).get()),
      add: (row) => Effect.sync(() => void db.insert(mentions).values(row).onConflictDoNothing().run()),
      update: (mentionId, change) =>
        Effect.sync(() => void db.update(mentions).set(change).where(eq(mentions.mentionId, mentionId)).run()),
      atWork: () =>
        Effect.sync(
          () =>
            db
              .select({ id: mentions.mentionId })
              .from(mentions)
              .where(inArray(mentions.state, ['started', 'reminded', 'stopping', 'confirming']))
              .all().length,
        ),
      threadOf: (root, companion, except) =>
        Effect.sync(
          () =>
            db
              .select({ thread: mentions.thread })
              .from(mentions)
              .where(
                and(
                  eq(mentions.root, root),
                  eq(mentions.companion, companion),
                  ne(mentions.thread, ''),
                  ne(mentions.mentionId, except),
                ),
              )
              .orderBy(desc(mentions.atMs))
              .get()?.thread,
        ),
    } satisfies MentionsRepository['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
