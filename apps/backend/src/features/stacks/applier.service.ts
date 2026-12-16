// The host's side: the stacks and containers the hub shows. Each round the snapshot is saved (containers.json), and the
// network fixes a Compose or Coolify recreation made necessary become jobs.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext } from '@/core/host-context.ts';
import type { CheckFailed } from '@/core/errors.ts';
import { StacksInventoryService } from './inventory.service.ts';

export class StacksApplierService extends Context.Service<
  StacksApplierService,
  { readonly check: Effect.Effect<void, CheckFailed> }
>()('agentlab/stacks/StacksApplierService') {
  static readonly make = Effect.gen(function* make() {
    const host = yield* HostContext;
    const inventory = yield* StacksInventoryService;
    return { check: inventory.joinNetworks(host).pipe(wide('host.stacks.check')) };
  });

  static readonly layer: Layer.Layer<StacksApplierService, never, HostContext> = Layer.effect(this, this.make).pipe(
    Layer.provide(StacksInventoryService.layer),
  );
}
