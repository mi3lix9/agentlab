// When the agent is paused: a chat a usage limit stopped (its resume waits), or every pooled Claude account at its limit.
import { Context, Effect, Layer, Ref } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Pause, type PauseApi } from '@/core/pause.ts';
import { Runner } from '@/core/runner.ts';
import { SignInsService } from '@/features/sign-ins/index.ts';
import { WaitsService } from './service.ts';

const POOL_LOOK_MS = 30_000; // how long one read of the pool's usage serves

export class WaitsPauseService extends Context.Service<WaitsPauseService, PauseApi>()(
  'agentlab/waits/WaitsPauseService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const waits = yield* WaitsService;
      const signIns = yield* SignInsService;
      const run = (yield* Runner).promise;
      // when the pool was last read, and when it frees Claude
      const seen = yield* Ref.make<{ at: number; freeAt: number | undefined } | undefined>(undefined);
      const poolFreeAt = Effect.gen(function* poolFreeAt() {
        const last = yield* Ref.get(seen);
        if (last && ctx.now() - last.at < POOL_LOOK_MS) return last.freeAt;
        const freeAt = yield* signIns.pool.freeAt;
        yield* Ref.set(seen, { at: ctx.now(), freeAt });
        return freeAt;
      });
      const until = Effect.gen(function* until() {
        const held = [yield* waits.pausedUntil(ctx.now()), yield* poolFreeAt].filter((t) => t !== undefined);
        return held.length ? Math.min(...held) : undefined;
      });
      return { until, promise: () => run(until) };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WaitsService.layer));

  // the same pause for the features that ask for it by core's Pause
  static readonly asPause = Layer.effect(Pause, Effect.service(this)).pipe(Layer.provide(this.layer));
}
