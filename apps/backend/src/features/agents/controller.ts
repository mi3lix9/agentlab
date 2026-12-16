// The hub's card of the agent (the owner's route: the app checks who calls before it).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Runner } from '@/core/runner.ts';
import { AgentsService } from './service.ts';

export class AgentsController extends Context.Service<
  AgentsController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/agents/AgentsController', {
  make: Effect.gen(function* make() {
    const run = (yield* Runner).promise;
    const agents = yield* AgentsService;
    return {
      routes: (app) => {
        serve(app, accounts.summary, () => run(agents.summary));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(AgentsService.layer));
}
