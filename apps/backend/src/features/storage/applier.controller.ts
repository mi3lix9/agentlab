// The host API's storage routes, for the hub: that the host is up, what its disks and agents hold, the breakdown asked
// for again, and a disk image's peek.
import { join } from 'node:path';
import { host as calls, Usage } from '@agentlab/core/host';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import { hostRoute, type HostRoute } from '@/core/utils/host-routes.ts';
import { EventsService } from '@/features/events/index.ts';
import { StorageApplierService } from './applier.service.ts';
import { usageOf } from './utils/storage.ts';

const EMPTY_USAGE: Usage = { at: 0, disks: {}, people: {}, units: {}, pool: null, converts: {}, images: [] };

export class StorageApplierController extends Context.Service<
  StorageApplierController,
  { readonly routes: readonly HostRoute[] }
>()('agentlab/storage/StorageApplierController', {
  make: Effect.gen(function* make() {
    const host = yield* HostContext;
    const applier = yield* StorageApplierService;
    const events = yield* EventsService;
    return {
      routes: [
        hostRoute(calls.health, () =>
          Effect.sync(() => ({ ok: true as const, checkedAt: usageOf(host.store)?.at ?? null })),
        ),
        hostRoute(calls.usage, () =>
          Effect.sync(() => {
            const parsed = Usage.safeParse(usageOf(host.store));
            return parsed.success ? parsed.data : EMPTY_USAGE;
          }),
        ),
        hostRoute(calls.rescan, () =>
          Effect.gen(function* rescanning() {
            yield* applier.rescan;
            yield* events.record('scan', 'Storage rescan requested from the hub');
            return { ok: true as const };
          }),
        ),
        hostRoute(calls.peek, (input) =>
          Effect.sync(() => {
            const got = host.store.load(join('peek', `${input.disk}.json`));
            if (typeof got !== 'object' || got === null || Array.isArray(got)) return { peek: null };
            const peek = got as Record<string, unknown>;
            // agentctl's peek file keeps epoch seconds
            return {
              peek: typeof peek['at'] === 'number' ? { ...peek, at: Math.round(peek['at'] * SECOND_MS) } : peek,
            };
          }),
        ),
      ],
    };
  }),
}) {
  static readonly layer: Layer.Layer<
    StorageApplierController,
    never,
    HostContext | StorageApplierService | EventsService
  > = Layer.effect(this, this.make);
}
