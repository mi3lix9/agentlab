// The agent's card gets what it says of the sign-ins and the code index from here, so the agents feature, which the hub
// reads too, imports none of the code that talks to T3.
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { AgentsCardService, type Card } from '@/features/agents/index.ts';
import { CodeIndexService } from '@/features/code-index/index.ts';
import { ConnectorsSigninService } from '@/features/connectors/index.ts';
import { SignInsService } from './service.ts';
import { cardOf } from './utils/card.ts';

export class SignInsCardService extends Context.Service<SignInsCardService, Card>()(
  'agentlab/sign-ins/SignInsCardService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const { signIns } = yield* SignInsService;
      const { keeper } = yield* ConnectorsSigninService;
      const index = yield* CodeIndexService;
      return AgentsCardService.make(
        Effect.gen(function* read() {
          const card = yield* Effect.promise(() => cardOf(ctx, signIns, (server) => keeper.state(server)));
          return { ...card, codeIndex: yield* index.health };
        }),
      );
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);

  // the agents feature's card, made of this one
  static readonly asCard = Layer.effect(AgentsCardService, Effect.service(this)).pipe(Layer.provide(this.layer));
}
