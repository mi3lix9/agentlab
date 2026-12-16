// The host API's alert route: the notices the host sent to admins' phones, newest first.
import { host as calls } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { hostRoute, type HostRoute } from '@/core/utils/host-routes.ts';
import { AlertsApplierService } from './applier.service.ts';

export class AlertsApplierController extends Context.Service<
  AlertsApplierController,
  { readonly routes: readonly HostRoute[] }
>()('agentlab/alerts/AlertsApplierController', {
  make: Effect.gen(function* make() {
    const alerts = yield* AlertsApplierService;
    return {
      routes: [hostRoute(calls.alerts, () => Effect.map(alerts.notices, (notices) => ({ notices })))],
    };
  }),
}) {
  static readonly layer: Layer.Layer<AlertsApplierController, never, AlertsApplierService> = Layer.effect(
    this,
    this.make,
  );
}
