// The alerts feature: the host's checks (memory, autoheal, services, the watchdog, storage) that raise notices, each
// incident's machine, and the hub's push of them to the admins' iPhones.
import { Layer } from 'effect';
import { StacksInventoryService } from '@/features/stacks/index.ts';
import { AlertsApplierService } from './applier.service.ts';
import { AlertsFilesService } from './files.service.ts';
import { AlertsService } from './service.ts';
import type { Sources } from './utils/notify.ts';

// The host's side, over the Host (HostContext) and the files it reads.
export const AlertsLayer = AlertsApplierService.layer.pipe(
  Layer.provide(Layer.mergeAll(AlertsFilesService.layer(), StacksInventoryService.layer)),
);

// The hub's side, over where it gets the notices and what it sends them with.
export const AlertsHubLayer = (from: Sources) => AlertsService.layer(from);

export { AlertsApplierController } from './applier.controller.ts';
export { AlertsApplierService } from './applier.service.ts';
export { AlertsFilesService } from './files.service.ts';
export { AlertsService } from './service.ts';
export { HOST_AGENT } from './utils/alerts.ts';
export { BACKLOG_MS, POLL_MS as ALERTS_POLL_MS } from './utils/notify.ts';
