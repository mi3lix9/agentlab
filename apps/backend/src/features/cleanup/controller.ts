// The host API's cleanup route: the last cleanup runs, for the hub's Cleanup page.
import { host as calls } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { hostRoute, type HostRoute } from '@/core/utils/host-routes.ts';
import { CleanupService } from './service.ts';

export class CleanupController extends Context.Service<CleanupController, { readonly routes: readonly HostRoute[] }>()(
  'agentlab/cleanup/CleanupController',
  {
    make: Effect.gen(function* make() {
      const cleanup = yield* CleanupService;
      return { routes: [hostRoute(calls.cleanup, () => cleanup.log)] };
    }),
  },
) {
  static readonly layer: Layer.Layer<CleanupController, never, CleanupService> = Layer.effect(this, this.make);
}
