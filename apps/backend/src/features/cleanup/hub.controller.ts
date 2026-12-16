// The Cleanup page's routes: the janitor's page, and a cleanup now or a dry one.
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/features/display/index.ts';
import { cleanup, cleanupNow } from './hub.page.ts';

export class CleanupHubController extends Context.Service<
  CleanupHubController,
  { readonly routes: readonly Route[] }
>()('agentlab/cleanup/CleanupHubController', {
  make: Effect.sync(() => ({
    routes: [
      route('GET', '/api/cleanup', 'page.cleanup', (v) => cleanup(v)),
      route('POST', '/api/cleanup/(run|preview)', 'page.cleanup', (v, m) => cleanupNow(v, m[0] ?? '')),
    ],
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
