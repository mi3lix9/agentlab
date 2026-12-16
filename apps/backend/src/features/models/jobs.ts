// The models feature's loop: each minute the tiers follow T3, and the agent's instructions follow them.
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { every } from '@/core/utils/loop.ts';
import { ModelsService } from './service.ts';

const FOLLOW_MS = 60_000;

export class ModelsJobs extends Context.Service<ModelsJobs, { readonly following: Effect.Effect<never> }>()(
  'agentlab/models/ModelsJobs',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const models = yield* ModelsService;
      return {
        following: every(FOLLOW_MS, models.follow, (error) => {
          ctx.log.warn('following the model tiers failed:', error);
        }),
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ModelsService.layer));
}
