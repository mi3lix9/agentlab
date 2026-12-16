// The host API's T3 frontend routes: what is built and served, and a build now.
import { host as calls } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { hostRoute, type HostRoute } from '@/core/utils/host-routes.ts';
import { T3FrontendBuildService } from './build.service.ts';

export class T3FrontendApplierController extends Context.Service<
  T3FrontendApplierController,
  { readonly routes: readonly HostRoute[] }
>()('agentlab/t3-frontend/T3FrontendApplierController', {
  make: Effect.gen(function* make() {
    const frontend = yield* T3FrontendBuildService;
    return {
      routes: [
        hostRoute(calls.t3Frontend, () => frontend.status),
        hostRoute(calls.t3FrontendBuild, () => frontend.rebuild),
      ],
    };
  }),
}) {
  static readonly layer: Layer.Layer<T3FrontendApplierController, never, T3FrontendBuildService> = Layer.effect(
    this,
    this.make,
  );
}
