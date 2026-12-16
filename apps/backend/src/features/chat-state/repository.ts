// companion.db's chat_states: reads and writes, no rules (the manager is utils/manager.ts).
import { and, asc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { chatStates, type ChatStateRow } from './schema.ts';

export interface ChatStates {
  readonly get: (thread: string) => Effect.Effect<ChatStateRow | undefined>;
  // the chats of the record `key`, and of the records `key#...` that belong to it (a draft's revisions)
  readonly ofOwner: (key: string) => Effect.Effect<ChatStateRow[]>;
  readonly ofThreads: (threads: readonly string[]) => Effect.Effect<ChatStateRow[]>;
  readonly put: (row: ChatStateRow) => Effect.Effect<void>;
  // a look at the chat ended (whatever it did): the reconcile pass takes the longest unchecked next
  readonly checked: (thread: string, at: number) => Effect.Effect<void>;
  // the chats the reconcile pass looks at: those not looked at yet or active, those put in a state since `since`, and
  // those without an owner's wish or refused that were last looked at before `since`; the longest unchecked first
  readonly open: (since: number, limit: number) => Effect.Effect<ChatStateRow[]>;
}

// `key` as a LIKE pattern's literal text.
const literal = (key: string) => key.replace(/[\\%_]/g, (c) => `\\${c}`);

export class ChatStateRepository extends Context.Service<ChatStateRepository, ChatStates>()(
  'agentlab/chat-state/ChatStateRepository',
  {
    make: Effect.gen(function* make() {
      const db = yield* Database;
      const service: ChatStates = {
        get: (thread) => Effect.sync(() => db.select().from(chatStates).where(eq(chatStates.threadId, thread)).get()),
        ofOwner: (key) =>
          Effect.sync(() =>
            db
              .select()
              .from(chatStates)
              .where(
                or(eq(chatStates.ownerKey, key), sql`${chatStates.ownerKey} LIKE ${`${literal(key)}#%`} ESCAPE '\\'`),
              )
              .all(),
          ),
        ofThreads: (threads) =>
          Effect.sync(() =>
            threads.length
              ? db
                  .select()
                  .from(chatStates)
                  .where(inArray(chatStates.threadId, [...threads]))
                  .all()
              : [],
          ),
        put: (row) =>
          Effect.sync(() => {
            db.insert(chatStates)
              .values(row)
              .onConflictDoUpdate({
                target: chatStates.threadId,
                set: {
                  ownerType: row.ownerType,
                  ownerKey: row.ownerKey,
                  state: row.state,
                  stateMs: row.stateMs,
                  sig: row.sig,
                  ownerLeft: row.ownerLeft,
                },
              })
              .run();
          }),
        checked: (thread, at) =>
          Effect.sync(() => {
            db.update(chatStates).set({ checkedMs: at }).where(eq(chatStates.threadId, thread)).run();
          }),
        open: (since, limit) =>
          Effect.sync(() =>
            db
              .select()
              .from(chatStates)
              .where(
                or(
                  inArray(chatStates.state, ['', 'active']),
                  and(eq(chatStates.state, 'settled'), gte(chatStates.stateMs, since)),
                  and(inArray(chatStates.state, ['ownerless', 'refused']), lt(chatStates.checkedMs, since)),
                ),
              )
              .orderBy(asc(chatStates.checkedMs), asc(chatStates.createdMs))
              .limit(limit)
              .all(),
          ),
      };
      return service;
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
