// The hub's QA kits group (the owner's routes: the app checks who calls before these).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Runner } from '@/core/runner.ts';
import { QaKitsService } from './service.ts';

export class QaKitsController extends Context.Service<
  QaKitsController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/qa-kits/QaKitsController', {
  make: Effect.gen(function* make() {
    const run = (yield* Runner).promise;
    const kits = yield* QaKitsService;
    return {
      routes: (app) => {
        serve(app, accounts.qaKits, () => run(kits.list));
        serve(app, accounts.qaKitAct, (input) =>
          run(
            Effect.map(input.action === 'make' ? kits.make(input.repo) : kits.stop(input.repo), (message) => ({
              message,
            })),
          ),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
