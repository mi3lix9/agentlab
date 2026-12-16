// The watches' chats on the agent's T3 (a watch's own chat is a Docket chat; its checks run in read-only ones of the
// "Watch checks" project), through the app's T3 access.
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { WatchModelMissing } from './errors.ts';
import type { WatchChats } from './utils/chats.ts';

export class WatchesChatsClient extends Context.Service<WatchesChatsClient, { readonly chats: WatchChats }>()(
  'agentlab/watches/WatchesChatsClient',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const t3 = (yield* Runner).promise;
      const client = () => ctx.t3.client(); // per call: a test that moves T3 is followed
      const chats: WatchChats = {
        approvalMode: ctx.t3.approvalRequired,
        checksRoot: () => ctx.t3.checksRoot(),
        open: (project, title, primer) =>
          t3(
            client()
              .startCheck(ctx.t3.checksRoot(), project, title, primer)
              .pipe(Effect.catch((e) => Effect.succeed({ error: e.why }))),
          ),
        mode: (thread) => t3(client().mode(thread)),
        hold: (thread) => t3(client().setMode(thread, ctx.t3.approvalRequired)),
        ask: (thread, message, schema) =>
          t3(
            client()
              .ask(thread, message, schema)
              .pipe(
                Effect.map((runId) => ({ runId })),
                Effect.catch((e) => Effect.succeed({ error: e.why })),
              ),
          ),
        status: (runId) => t3(client().runStatus(runId)),
        pending: (thread) => t3(client().pending(thread)),
        respond: (thread, requestId, decision) => t3(client().respond(thread, requestId, decision)),
        output: (runId) => t3(client().submitted(runId)),
        compacted: (thread) => t3(client().compacted(thread)),
        settle: (thread) => t3(client().settle(thread)),
        standard: (thread) =>
          t3(
            Effect.gen(function* standard() {
              const t3Client = client();
              const resolved = yield* t3Client.tiers;
              if (!resolved) return yield* new WatchModelMissing({ message: 'T3 reports no model' });
              yield* t3Client.configure(thread, {
                instanceId: resolved.instance,
                model: resolved.tiers.standard.model,
              });
            }),
          ),
        model: (thread) => t3(client().model(thread)),
      };
      return { chats };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
