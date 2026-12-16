// The agent's card: what the hub's Home shows of it (sign-ins, connectors, onboarding, resources, T3's update, the
// tools held back and the code index).
import { Context, Effect, Layer } from 'effect';
import type { Summary } from '@agentlab/core/accounts';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { AgentsCardService } from './card.service.ts';
import { summary } from './utils/summary.ts';

export class AgentsService extends Context.Service<AgentsService, { readonly summary: Effect.Effect<Summary> }>()(
  'agentlab/agents/AgentsService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const card = yield* AgentsCardService;
      return {
        summary: Effect.gen(function* read() {
          const parts = yield* card.parts;
          return yield* Effect.promise(() => summary(ctx, parts));
        }),
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
