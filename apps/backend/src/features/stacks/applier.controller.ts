// The host API's container routes, for the hub: the containers as last seen, one restarted, one's logs. Only a container
// of one of our stacks (or an extra stack the hub was given) is named.
import { host as calls, type Containers } from '@agentlab/core/host';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import { LOG_TAIL_LINES } from '@/core/utils/host-settings.ts';
import { hostRoute, type HostRoute } from '@/core/utils/host-routes.ts';
import { EventsService } from '@/features/events/index.ts';
import { containersOf } from './utils/containers.ts';
import { knownContainer } from './utils/known.ts';

const EMPTY_CONTAINERS: Containers = { at: 0, items: [], stacks: [] };

export class StacksApplierController extends Context.Service<
  StacksApplierController,
  { readonly routes: readonly HostRoute[] }
>()('agentlab/stacks/StacksApplierController', {
  make: Effect.gen(function* make() {
    const host = yield* HostContext;
    const events = yield* EventsService;
    return {
      routes: [
        hostRoute(calls.containers, () => Effect.sync(() => containersOf(host.store) ?? EMPTY_CONTAINERS)),
        hostRoute(calls.restart, (input) =>
          Effect.gen(function* restarting() {
            if (!knownContainer(host, input.container, false))
              return yield* Effect.fail(refuse(404, 'unknown container'));
            const row = containersOf(host.store)?.items.find((c) => c.name === input.container);
            const { code, out } = yield* Effect.promise(() => host.run(['docker', 'restart', input.container]));
            const service = row?.service ?? input.container;
            yield* events.record(
              'restart',
              `${service} restarted from the hub`,
              code === 0 ? '' : out.slice(-200),
              code === 0,
            );
            return { ok: code === 0, message: code === 0 ? `${service} restarted` : out.slice(-200) };
          }),
        ),
        hostRoute(calls.logs, (input) =>
          Effect.gen(function* logging() {
            if (!knownContainer(host, input.container, true))
              return yield* Effect.fail(refuse(404, 'unknown container'));
            const { out } = yield* Effect.promise(() =>
              host.run(['docker', 'logs', '--tail', String(LOG_TAIL_LINES), '--timestamps', input.container]),
            );
            return { text: out.slice(-200_000), at: Date.now() };
          }),
        ),
      ],
    };
  }),
}) {
  static readonly layer: Layer.Layer<StacksApplierController, never, HostContext | EventsService> = Layer.effect(
    this,
    this.make,
  );
}
