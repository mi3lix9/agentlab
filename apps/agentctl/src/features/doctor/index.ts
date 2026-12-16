// `agentctl doctor`: every check the cluster depends on, each with its fix. The command (command.ts) runs the checks of
// the services in order; main.ts imports it by path.
import { Layer } from 'effect';
import { DoctorCommand } from './command.ts';
import { DoctorHostService } from './host.service.ts';
import { DoctorNetworkService } from './network.service.ts';
import { DoctorProbeService } from './probe.service.ts';
import { DoctorSafeguardsService } from './safeguards.service.ts';
import { DoctorStacksService } from './stacks.service.ts';
import { DoctorStorageService } from './storage.service.ts';
import { DoctorWslService } from './wsl.service.ts';

const base = Layer.mergeAll(DoctorProbeService.layer, DoctorWslService.layer);

const checks = Layer.mergeAll(
  DoctorStorageService.layer,
  DoctorSafeguardsService.layer,
  DoctorNetworkService.layer,
  DoctorStacksService.layer,
).pipe(Layer.provideMerge(base));

// The doctor command and its services; needs the core and the services of the features it checks (stacks, apply, updates,
// network, storage, backups, safeguards, deps, setup, companions, host agent, code index).
export const DoctorLayer = DoctorCommand.layer.pipe(
  Layer.provideMerge(DoctorHostService.layer),
  Layer.provideMerge(checks),
);

export { DoctorHostService, type DoctorHost } from './host.service.ts';
export { DoctorNetworkService, type DoctorNetwork } from './network.service.ts';
export { DoctorProbeService, type DoctorProbe } from './probe.service.ts';
export { DoctorSafeguardsService, type DoctorSafeguards } from './safeguards.service.ts';
export { DoctorStacksService, type DoctorStacks } from './stacks.service.ts';
export { DoctorStorageService, type DoctorStorage } from './storage.service.ts';
export { DoctorWslService, type DoctorWsl } from './wsl.service.ts';
