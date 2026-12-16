// The host API's activity-log routes: the events the hub shows, and the ones agentctl records through it.
import { host as calls } from '@agentlab/core/host';
import { Context, Effect, Layer } from 'effect';
import { hostRoute, type HostRoute } from '@/core/utils/host-routes.ts';
import { EventsService } from './service.ts';

export class EventsApplierController extends Context.Service<
  EventsApplierController,
  { readonly routes: readonly HostRoute[] }
>()('agentlab/events/EventsApplierController', {
  make: Effect.gen(function* make() {
    const events = yield* EventsService;
    return {
      routes: [
        hostRoute(calls.events, (input) =>
          Effect.map(
            events.list(
              input.kinds
                ?.split(',')
                .map((k) => k.trim())
                .filter(Boolean),
              input.limit ?? 200,
            ),
            (list) => ({ events: list }),
          ),
        ),
        hostRoute(calls.event, (input) =>
          Effect.as(events.record(input.kind, input.title, input.detail, input.ok), { ok: true as const }),
        ),
      ],
    };
  }),
}) {
  static readonly layer: Layer.Layer<EventsApplierController, never, EventsService> = Layer.effect(this, this.make);
}
