// `agentctl apply`: every step reads the current state and changes only what differs. The command (command.ts) runs the
// steps of the services in order; main.ts imports it by path.
import { Layer } from 'effect';
import { ApplyCommand } from './command.ts';
import { ApplyFilesService } from './files.service.ts';
import { ApplyHostService } from './host.service.ts';
import { ApplyKeysService } from './keys.service.ts';

const services = Layer.mergeAll(ApplyFilesService.layer, ApplyHostService.layer).pipe(
  Layer.provideMerge(ApplyKeysService.layer),
);

// The apply command and its services; needs the core and the services of the features its steps run.
export const ApplyLayer = ApplyCommand.layer.pipe(Layer.provideMerge(services));

export { ApplyFilesService, type ApplyFiles } from './files.service.ts';
export { ApplyHostService, type ApplyHost } from './host.service.ts';
export { ApplyKeysService, type ApplyKeys } from './keys.service.ts';
export {
  BRIDGED_SEED,
  companionList,
  FIREWALL_UNIT,
  HOST_SERVICES,
  SIGN_INS,
  type Applied,
  type CompanionEntry,
} from './utils/applied.ts';
