// The hub's routes for the T3 desktop: the "Use in T3 desktop" card and its Rebuild, and the chat lookup the T3 fork
// calls (read-only; the shell lets t3code://app read it cross-origin, under the same sign-in as every route).
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/features/display/index.ts';
import { t3Desktop, t3Rebuild } from './hub.page.ts';
import { t3Thread } from './thread.page.ts';

export class T3FrontendHubController extends Context.Service<
  T3FrontendHubController,
  { readonly routes: readonly Route[] }
>()('agentlab/t3-frontend/T3FrontendHubController', {
  make: Effect.sync(() => ({
    routes: [
      route('GET', '/api/t3-frontend', 'page.t3desktop', (v) => t3Desktop(v)),
      route('POST', '/api/t3-frontend/build', ['page.t3desktop', 'page.manage'], (v) => t3Rebuild(v)),
      route('GET', '/api/t3/thread', null, (v, _m, input) => t3Thread(v, input)),
    ],
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
