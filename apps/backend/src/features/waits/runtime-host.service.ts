// The runs of a chat whose restart the owner cancelled, as the chats' runtime routes ask for them.
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { ChatsRuntimeHost } from '@/features/chats/index.ts';
import { WaitsService } from './service.ts';

export class WaitsRuntimeHostService extends Context.Service<
  WaitsRuntimeHostService,
  { readonly cancelled: (thread: string) => Promise<string[]> }
>()('agentlab/waits/WaitsRuntimeHostService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const waits = yield* WaitsService;
    const run = (yield* Runner).promise;
    return { cancelled: (thread) => run(waits.cancelledIn(thread, ctx.now())) };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WaitsService.layer));

  // the chats feature's host, made of this one
  static readonly asHost = Layer.effect(ChatsRuntimeHost, Effect.service(this)).pipe(Layer.provide(this.layer));
}
