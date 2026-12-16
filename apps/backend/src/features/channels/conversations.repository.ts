// channels.db's threads (which companion owns each), contacts (when someone last wrote in a conversation) and posted
// watch buttons: reads and writes only.
import { and, eq, gte, lt } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { Database } from '@/core/database.ts';
import { buttons, contacts, threads } from './schema.ts';

export class ChannelsConversationsRepository extends Context.Service<
  ChannelsConversationsRepository,
  {
    readonly threadOwner: (channel: string, conversation: string, thread: string) => string | null;
    readonly ownThread: (
      channel: string,
      conversation: string,
      thread: string,
      companion: string,
      atMs: number,
    ) => void;
    readonly contact: (channel: string, conversation: string, atMs: number) => void;
    readonly contactedSince: (channel: string, conversation: string, sinceMs: number) => boolean;
    readonly addButton: (channel: string, conversation: string, ts: string, hash: string, atMs: number) => void;
    readonly buttonAt: (channel: string, conversation: string, ts: string, hash: string) => number | undefined;
    readonly dropButtonsBefore: (atMs: number) => void;
  }
>()('agentlab/channels/ChannelsConversationsRepository', {
  make: Effect.gen(function* make() {
    const db = yield* Database;
    return {
      threadOwner: (channel, conversation, thread) =>
        db
          .select({ companion: threads.companionId })
          .from(threads)
          .where(
            and(eq(threads.channelId, channel), eq(threads.conversation, conversation), eq(threads.thread, thread)),
          )
          .get()?.companion ?? null,
      ownThread: (channelId, conversation, thread, companionId, atMs) => {
        db.insert(threads)
          .values({ channelId, conversation, thread, companionId, atMs })
          .onConflictDoUpdate({
            target: [threads.channelId, threads.conversation, threads.thread],
            set: { companionId, atMs },
          })
          .run();
      },
      contact: (channelId, conversation, atMs) => {
        db.insert(contacts)
          .values({ channelId, conversation, atMs })
          .onConflictDoUpdate({ target: [contacts.channelId, contacts.conversation], set: { atMs } })
          .run();
      },
      contactedSince: (channel, conversation, sinceMs) =>
        Boolean(
          db
            .select({ atMs: contacts.atMs })
            .from(contacts)
            .where(
              and(
                eq(contacts.channelId, channel),
                eq(contacts.conversation, conversation),
                gte(contacts.atMs, sinceMs),
              ),
            )
            .get(),
        ),
      addButton: (channelId, conversation, ts, hash, atMs) => {
        db.insert(buttons)
          .values({ channelId, conversation, ts, hash, atMs })
          .onConflictDoUpdate({
            target: [buttons.channelId, buttons.conversation, buttons.ts, buttons.hash],
            set: { atMs },
          })
          .run();
      },
      buttonAt: (channel, conversation, ts, hash) =>
        db
          .select({ atMs: buttons.atMs })
          .from(buttons)
          .where(
            and(
              eq(buttons.channelId, channel),
              eq(buttons.conversation, conversation),
              eq(buttons.ts, ts),
              eq(buttons.hash, hash),
            ),
          )
          .get()?.atMs,
      dropButtonsBefore: (atMs) => {
        db.delete(buttons).where(lt(buttons.atMs, atMs)).run();
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
