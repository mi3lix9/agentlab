// The hub's Accounts page, its buttons, the sign-in states and onboarding (the owner's routes: the app checks who calls
// before these).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { Runner } from '@/core/runner.ts';
import { SignInsService } from './service.ts';

export class SignInsController extends Context.Service<
  SignInsController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/sign-ins/SignInsController', {
  make: Effect.gen(function* make() {
    const run = (yield* Runner).promise;
    const signIns = yield* SignInsService;
    return {
      routes: (app) => {
        serve(app, accounts.page, () => run(signIns.page));
        serve(app, accounts.act, (input) =>
          run(
            signIns.act(input).pipe(
              Effect.map((message) => ({ message })),
              Effect.catchTag('UnknownAction', (refused) => Effect.fail(refuse(400, refused.message))),
            ),
          ),
        );
        serve(app, accounts.state, (input) =>
          run(
            signIns
              .stateOf(input.p)
              .pipe(Effect.catchTag('NoSuchSignIn', () => Effect.fail(refuse(404, 'no such sign-in')))),
          ),
        );
        serve(app, accounts.onboarding, () => run(signIns.onboarding));
        serve(app, accounts.finishOnboarding, () =>
          run(
            Effect.flatMap(signIns.finishOnboarding, (why) =>
              why ? Effect.fail(refuse(409, why)) : signIns.onboarding,
            ),
          ),
        );
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
