// The code index switch (the codebase-memory server every chat can ask) and what the index is doing.
import { set, withLogger } from 'evlog/effect';
import { Context, Effect, Layer } from 'effect';
import type { CodeIndexHealth } from '@agentlab/core/accounts';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { IndexQueue } from '@/core/queue.ts';
import { follow, on, turn } from './utils/codeindex.ts';
import { health, status, type Status } from './utils/job.ts';

export class CodeIndexService extends Context.Service<
  CodeIndexService,
  {
    readonly on: Effect.Effect<boolean>;
    readonly status: Effect.Effect<Status>;
    readonly health: Effect.Effect<CodeIndexHealth>;
    // the switch saved and the server registered or removed -> '' or what went wrong
    readonly turn: (want: boolean) => Effect.Effect<string>;
    // both CLIs serve the index exactly while it is on
    readonly follow: Effect.Effect<void>;
  }
>()('agentlab/code-index/CodeIndexService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const queue = yield* IndexQueue;
    return {
      on: Effect.sync(() => on(ctx)),
      status: Effect.promise(() => status(ctx, queue)),
      health: Effect.promise(() => health(ctx, queue)),
      turn: (want) =>
        Effect.gen(function* turnIndex() {
          const why = yield* Effect.promise(() => turn(ctx, want));
          yield* set({ codeIndex: { on: want, failed: why !== '' } });
          return why;
        }).pipe(withLogger('code_index.turn')),
      follow: Effect.promise(() => follow(ctx)),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
