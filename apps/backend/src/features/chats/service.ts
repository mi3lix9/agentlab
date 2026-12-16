// Whose a T3 chat is: the companion that started it over the bridge (only it sends to, stops or ends it) and the
// companion record it speaks for (its Docket tools and role). A chat with no row is one of the agent's own.
import { Context, Effect, Layer } from 'effect';
import { withLogger } from 'evlog/effect';
import { ChatsRepository } from './repository.ts';

export const GRANT_WAIT_MS = 20_000; // below Claude Code's MCP start timeout
export const START_KEPT_MS = 86_400_000; // a retried bridge start gets its chat back for a day

export interface BridgeStart {
  threadId: string;
  companionId: string; // the companion's cluster name (its bot's container)
  personaId: string | undefined; // its record, when it has one
  requestId: string; // <companion>/<the start's request id>
  atMs: number;
}

export interface MentionStart {
  threadId: string;
  mentionId: string;
  personaId: string; // the companion record asked
  atMs: number;
}

export class ChatsService extends Context.Service<
  ChatsService,
  {
    // while `start` opens a companion's chat, a chat with no row yet waits for it (speaksFor), so the new chat never
    // sees the agent's own tools first
    readonly granting: <A, E>(start: Effect.Effect<A, E>) => Effect.Effect<A, E>;
    // the record chat `threadId` speaks for; '' for the agent's own chats; undefined while a companion's chat is still
    // starting past waitMs (the caller then gets no tools)
    readonly speaksFor: (threadId: string, waitMs?: number) => Effect.Effect<string | undefined>;
    // whether a companion started the chat over the bridge, with a record or not
    readonly bridged: (threadId: string) => Effect.Effect<boolean>;
    // whether companion `companionId` (its record `personaId`) may send to, stop or end the chat: the one that started
    // it over the bridge, or the record a chat no companion started speaks for
    readonly owns: (companionId: string, personaId: string | undefined, threadId: string) => Effect.Effect<boolean>;
    // the chat a bridge start with this request id opened in the last day
    readonly keptStart: (requestId: string, nowMs: number) => Effect.Effect<string | undefined>;
    readonly startedOverBridge: (start: BridgeStart) => Effect.Effect<void>;
    // for good: a reply in its Docket thread goes on in the same chat
    readonly startedForMention: (start: MentionStart) => Effect.Effect<void>;
    readonly archived: (threadId: string, atMs: number) => Effect.Effect<void>;
  }
>()('agentlab/chats/ChatsService', {
  make: Effect.gen(function* make() {
    const repo = yield* ChatsRepository;
    let pending = 0;
    const waiters = new Set<() => void>();
    const settled = (waitMs: number) =>
      Effect.callback<boolean>((resume) => {
        const timer = setTimeout(() => {
          waiters.delete(wake);
          resume(Effect.succeed(false));
        }, waitMs);
        function wake(): void {
          clearTimeout(timer);
          resume(Effect.succeed(true));
        }
        waiters.add(wake);
        return Effect.sync(() => {
          clearTimeout(timer);
          waiters.delete(wake);
        });
      });
    const startDone = Effect.sync(() => {
      pending -= 1;
      if (pending > 0) return;
      const woken = [...waiters];
      waiters.clear();
      for (const wake of woken) wake();
    });
    return {
      granting: (start) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            pending += 1;
          }),
          () => start,
          () => startDone,
        ),
      speaksFor: (threadId, waitMs = GRANT_WAIT_MS) =>
        Effect.gen(function* speaksFor() {
          if (!threadId) return '';
          const row = yield* repo.get(threadId);
          if (row) return row.personaId ?? ''; // written whole as the chat started: nothing more is coming
          if (pending === 0) return '';
          const woken = yield* settled(waitMs);
          const after = yield* repo.get(threadId);
          if (after) return after.personaId ?? '';
          return woken ? '' : undefined;
        }),
      bridged: (threadId) => Effect.map(repo.get(threadId), (row) => Boolean(row?.companionId)),
      owns: (companionId, personaId, threadId) =>
        Effect.map(repo.get(threadId), (row) => {
          if (row?.companionId) return row.companionId === companionId;
          return Boolean(row?.personaId) && row?.personaId === personaId;
        }),
      keptStart: (requestId, nowMs) =>
        Effect.gen(function* keptStart() {
          const row = yield* repo.byRequest(requestId);
          if (!row) return undefined;
          if (row.createdMs > nowMs - START_KEPT_MS) return row.threadId;
          yield* repo.forgetRequest(requestId); // too old to be a retry: the id may open a new chat
          return undefined;
        }),
      startedOverBridge: (s) =>
        repo
          .add({
            threadId: s.threadId,
            purpose: 'bridge',
            companionId: s.companionId,
            personaId: s.personaId ?? null,
            requestId: s.requestId,
            createdMs: s.atMs,
          })
          .pipe(
            withLogger('chats.bridge_start', { fields: { chat: { thread: s.threadId }, companion: s.companionId } }),
          ),
      startedForMention: (s) =>
        repo
          .put({
            threadId: s.threadId,
            purpose: 'mention',
            mentionId: s.mentionId,
            personaId: s.personaId,
            createdMs: s.atMs,
          })
          .pipe(withLogger('chats.mention_start', { fields: { chat: { thread: s.threadId }, mention: s.mentionId } })),
      archived: (threadId, atMs) => repo.archive(threadId, atMs),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ChatsRepository.layer));
}
