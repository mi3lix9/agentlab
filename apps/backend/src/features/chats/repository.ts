// runs.db's chats rows: reads and writes only.
import { eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { chats, type Chat } from './schema.ts';

export type NewChat = typeof chats.$inferInsert;

export class ChatsRepository extends Context.Service<
  ChatsRepository,
  {
    readonly get: (threadId: string) => Effect.Effect<Chat | undefined>;
    readonly byRequest: (requestId: string) => Effect.Effect<Chat | undefined>;
    // a new chat's row; one already there stays as it is
    readonly add: (chat: NewChat) => Effect.Effect<void>;
    // the chat's row, its purpose, mention and record set to these whether it had a row or not
    readonly put: (chat: NewChat) => Effect.Effect<void>;
    readonly setCompanion: (threadId: string, companionId: string) => Effect.Effect<void>;
    readonly forgetRequest: (requestId: string) => Effect.Effect<void>;
    readonly archive: (threadId: string, atMs: number) => Effect.Effect<void>;
    // the Docket issue of the run the chat is bound to (its dispatch's identifier, and its title while the dispatch holds
    // it), or undefined for a chat no run holds
    readonly issueOf: (threadId: string) => Effect.Effect<{ identifier: string; title: string } | undefined>;
  }
>()('agentlab/chats/ChatsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      get: (threadId) => Effect.sync(() => db.select().from(chats).where(eq(chats.threadId, threadId)).get()),
      byRequest: (requestId) => Effect.sync(() => db.select().from(chats).where(eq(chats.requestId, requestId)).get()),
      add: (chat) => Effect.sync(() => db.insert(chats).values(chat).onConflictDoNothing().run()),
      put: (chat) =>
        Effect.sync(() =>
          db
            .insert(chats)
            .values(chat)
            .onConflictDoUpdate({
              target: chats.threadId,
              set: { purpose: chat.purpose, mentionId: chat.mentionId ?? null, personaId: chat.personaId ?? null },
            })
            .run(),
        ),
      setCompanion: (threadId, companionId) =>
        Effect.sync(() => db.update(chats).set({ companionId }).where(eq(chats.threadId, threadId)).run()),
      forgetRequest: (requestId) =>
        Effect.sync(() => db.update(chats).set({ requestId: null }).where(eq(chats.requestId, requestId)).run()),
      archive: (threadId, atMs) =>
        Effect.sync(() => db.update(chats).set({ archivedMs: atMs }).where(eq(chats.threadId, threadId)).run()),
      // the runs table is the runs feature's: read here by name, as the chats' bindings read its stage
      issueOf: (threadId) =>
        Effect.sync(() => {
          const row = db.get<{ identifier: string | null; title: string | null }>(
            sql`select json_extract(r.dispatch, '$.issue.identifier') as identifier,
                       json_extract(r.dispatch, '$.issue.title') as title
                from chats c join runs r on r.run_id = c.run_id
                where c.thread_id = ${threadId} limit 1`,
          );
          return row?.identifier ? { identifier: row.identifier, title: row.title ?? '' } : undefined;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
