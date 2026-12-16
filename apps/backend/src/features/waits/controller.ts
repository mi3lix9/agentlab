// The hub's nudges (for the agent's owner: the app checks who calls before these routes): the waits, and each one sent
// now, all of them sent now, cancelled or scheduled again.
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { refuse, serve } from '@agentlab/platform/rpc/fastify';
import { Runner } from '@/core/runner.ts';
import { WaitsService } from './service.ts';

export class WaitsController extends Context.Service<
  WaitsController,
  { readonly routes: (app: FastifyInstance, nowMs: () => number) => void }
>()('agentlab/waits/WaitsController', {
  make: Effect.gen(function* make() {
    const run = (yield* Runner).promise;
    const waits = yield* WaitsService;
    // '': done; else why it could not be, as the 409 the hub shows
    const answered = (why: string) => (why ? Effect.fail(refuse(409, why)) : Effect.succeed({ ok: true as const }));
    return {
      routes: (app, nowMs) => {
        serve(app, accounts.nudges, () => run(Effect.map(waits.listing(nowMs()), (nudges) => ({ nudges }))));
        serve(app, accounts.nudgeNow, (input) => run(Effect.flatMap(waits.nudgeNow(input.run, nowMs()), answered)));
        serve(app, accounts.nudgeAll, () => run(waits.nudgeAll(nowMs())));
        serve(app, accounts.nudgeCancel, (input) =>
          run(Effect.flatMap(waits.cancel(input.run, 'the owner', nowMs()), answered)),
        );
        serve(app, accounts.nudgeRestore, (input) => run(Effect.flatMap(waits.restore(input.run, nowMs()), answered)));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WaitsService.layer));
}
