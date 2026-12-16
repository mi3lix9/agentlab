// The companion bridge's rules: which companion a key is, which chats it owns, and how it starts a chat. A chat a
// companion bot starts speaks for that companion's record: it gets the companion's Docket tools and the role the owner
// wrote for it.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { COMPANION_NAME } from '@agentlab/core/names';
import { keyMatches } from '@/core/key.ts';
import { Runner } from '@/core/runner.ts';
import type { ChatsService } from './service.ts';
import { bridgeError } from './utils/answer.ts';
import { modelOf, type StartInput } from './utils/bridge.ts';
import { companions } from './utils/companions.ts';

type Chats = Context.Service.Shape<typeof ChatsService>;

export class ChatsBridgeService extends Context.Service<
  ChatsBridgeService,
  {
    // The companion whose key `key` is (constant time); '' when it is none of theirs.
    readonly companionOf: (key: string) => Effect.Effect<string>;
    // Whether `companion` started chat `thread` through the bridge, or Docket granted it to that companion's record.
    readonly owns: (chats: Chats, companion: string, thread: string) => Effect.Effect<boolean>;
    // The chat for a start: the one this companion's request id already opened, or a new one.
    readonly start: (chats: Chats, companion: string, input: StartInput) => Effect.Effect<string, unknown>;
  }
>()('agentlab/chats/ChatsBridgeService', {
  make: Effect.gen(function* chatsBridge() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const inFlight = new Map<string, Promise<string>>();

    const startNew = (chats: Chats, companion: string, request: string, input: StartInput) => {
      const p = companions.ofContainer(ctx, companion);
      const role = p?.prompt ? `You work as ${p.name}. The owner describes your role:\n${p.prompt}\n\n` : '';
      const open = ctx.t3
        .client()
        .start({
          project: input.project,
          title: input.title ?? '',
          prompt: role + input.message,
          model: modelOf(ctx.t3.modelSettings(), input.tier, input.effort),
        })
        .pipe(
          Effect.mapError((error) => bridgeError(ctx, error, 'T3 did not start the chat')),
          Effect.tap((threadId) =>
            chats.startedOverBridge({
              threadId,
              companionId: companion,
              personaId: p?.id,
              requestId: request,
              atMs: ctx.now(),
            }),
          ),
        );
      return chats.granting(open);
    };

    return {
      companionOf: (key) =>
        Effect.sync(() => {
          let names: string[];
          try {
            names = readdirSync(ctx.paths.bridgeKeys);
          } catch {
            return '';
          }
          for (const file of names) {
            const name = file.endsWith('.key') ? file.slice(0, -4) : '';
            if (COMPANION_NAME.test(name) && keyMatches(join(ctx.paths.bridgeKeys, file), key)) return name;
          }
          return '';
        }),
      owns: (chats, companion, thread) => chats.owns(companion, companions.ofContainer(ctx, companion)?.id, thread),
      start: (chats, companion, input) =>
        Effect.gen(function* start() {
          const request = `${companion}/${input.requestId}`;
          const kept = yield* chats.keptStart(request, ctx.now());
          if (kept) return kept;
          const running = inFlight.get(request);
          const work =
            running ?? run(startNew(chats, companion, request, input)).finally(() => inFlight.delete(request));
          if (!running) inFlight.set(request, work);
          return yield* Effect.tryPromise({ try: () => work, catch: (error) => error });
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
