// `agentctl update` and the reload of the services onto a new release. The update command (command.ts) runs the parts
// the services here do; main.ts imports it by path (apply imports this index, so the index cannot import the command).
import { Layer } from 'effect';
import { UpdatesAgentreloadService } from './agentreload.service.ts';
import { UpdatesCodekeyService } from './codekey.service.ts';
import { UpdatesHostService } from './host.service.ts';
import { UpdatesOverlayService } from './overlay.service.ts';
import { UpdatesRecordsService } from './record.service.ts';
import { UpdatesReloadService } from './reload.service.ts';
import { UpdatesRolloutService } from './rollout.service.ts';
import { UpdatesSafeupdateService } from './safeupdate.service.ts';

// The services of the update; needs the core and the stacks.
export const UpdatesLayer = Layer.mergeAll(
  UpdatesOverlayService.layer,
  UpdatesRecordsService.layer,
  UpdatesHostService.layer,
  UpdatesSafeupdateService.layer,
  UpdatesRolloutService.layer,
  UpdatesReloadService.layer,
).pipe(Layer.provideMerge(UpdatesAgentreloadService.layer), Layer.provideMerge(UpdatesCodekeyService.layer));

export { UpdatesAgentreloadService, type UpdatesAgentreload } from './agentreload.service.ts';
export { UpdatesCodekeyService, type UpdatesCodekey } from './codekey.service.ts';
export { UpdatesHostService, type UpdatesHost } from './host.service.ts';
export { UpdatesOverlayService, type UpdatesOverlay } from './overlay.service.ts';
export { UpdatesRecordsService, type UpdatesRecords } from './record.service.ts';
export { UpdatesReloadService, type UpdatesReload } from './reload.service.ts';
export { UpdatesRolloutService, type UpdatesRollout } from './rollout.service.ts';
export { UpdatesSafeupdateService, type UpdatesSafeupdate } from './safeupdate.service.ts';
export { Progress, type Step, type UpdateEvent, type UpdateState } from './machine.ts';
export type { Reloaded } from './utils/reload.ts';
export type { Change } from './utils/rollout.ts';
export type { AgentStep, OnBusy, Outcome, UpdateOptions, UpdateRecord, Waited } from './utils/update.ts';
