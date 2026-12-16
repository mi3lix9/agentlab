// The deploys feature: the changes an admin asks of the machine (add, resize or remove an agent, disk sizes, the short
// address, deploy a stack). The hub's side validates them and queues each as a host job; the host's side runs the
// job's agentctl command in a transient systemd unit with a memory cap and keeps its log.
import { Layer } from 'effect';
import { DeploysApplierService } from './applier.service.ts';
import { DeploysController } from './controller.ts';
import { DeploysService } from './service.ts';

// Both sides: the hub's service with its controller, and the host's applier (over the HostContext).
export const DeploysLayer = Layer.mergeAll(
  DeploysApplierService.layer,
  DeploysService.layer,
  DeploysController.layer.pipe(Layer.provide(DeploysService.layer)),
);

export { DeploysApplierController } from './applier.controller.ts';
export { DeploysApplierService, type DeploysApplier } from './applier.service.ts';
export { DeploysController } from './controller.ts';
export { UnitLost, UnitNotStarted } from './errors.ts';
export { DeploysService } from './service.ts';
export { accessSetup } from './utils/page.ts';
export { command } from './utils/manage.ts';
export {
  agentctlEnv,
  AGENTCTL_LIMITS,
  DETAIL_LINES,
  jsonReply,
  logPath,
  LOST_AFTER_MS,
  summary,
  unitName,
  UnitRun,
  type Ended,
} from './utils/units.ts';
