// The stacks feature: the stacks and containers the hub shows. The host's side watches them (containers.json, written
// once by the watcher and read through containersOf) and joins the networks a recreation lost; the hub's side lists the
// rendered compose files and shows each stack's containers and compose file (their grouping by agent is
// src/core/utils/stacks.ts, which the other screens read the same way).
import { Layer } from 'effect';
import { StacksController } from './controller.ts';
import { StacksInventoryService } from './inventory.service.ts';
import { StacksRenderedService } from './rendered.service.ts';
import { StacksService } from './service.ts';
import type { Stack as ComposeStack } from './utils/inventory.ts';
import type { Stack } from './utils/rendered.ts';

// What the hub's side needs, over the compose files rendered under `rendered`.
export const StacksLayer = (rendered: string) =>
  Layer.mergeAll(StacksService.layer, StacksController.layer).pipe(
    Layer.provideMerge(StacksRenderedService.layer(rendered)),
  );

// The rendered stacks as the hub's screens read them: a stack with no compose file is a Refusal.
export interface StacksApi {
  list(): Stack[];
  read(sid: string): string;
}

// The inventory as the code that is not on Effect yet calls it.
const inventory = StacksInventoryService.make();

export const stacks = (root: string): ComposeStack[] => inventory.stacks(root);

export { StacksApplierController } from './applier.controller.ts';
export { StacksApplierService } from './applier.service.ts';
export { StacksController } from './controller.ts';
export { NetworkFixFailed, UnknownStack } from './errors.ts';
export { StacksInventoryService } from './inventory.service.ts';
export { StacksRenderedService } from './rendered.service.ts';
export { StacksService } from './service.ts';
export { containersOf } from './utils/containers.ts';
export { labels } from './utils/inventory.ts';
export { knownContainer } from './utils/known.ts';
export type { Stack } from './utils/rendered.ts';
