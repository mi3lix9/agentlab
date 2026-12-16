// The hub's switch for the usage window pings (the owner's routes: the app checks who calls before these).
import type { FastifyInstance } from 'fastify';
import { Context, Effect, Layer } from 'effect';
import { accounts } from '@agentlab/core/accounts';
import { serve } from '@agentlab/platform/rpc/fastify';
import { Runner } from '@/core/runner.ts';
import { KeepaliveService } from './service.ts';

export class KeepaliveController extends Context.Service<
  KeepaliveController,
  { readonly routes: (app: FastifyInstance) => void }
>()('agentlab/keepalive/KeepaliveController', {
  make: Effect.gen(function* make() {
    const run = (yield* Runner).promise;
    const keepalive = yield* KeepaliveService;
    return {
      routes: (app) => {
        serve(app, accounts.keepalive, () => run(keepalive.view));
        serve(app, accounts.saveKeepalive, (input) => run(keepalive.save(input.enabled)));
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(KeepaliveService.layer));
}
