// The T3 desktop's custom frontend: agentlab served inside T3 (View → Use Custom Frontend…). The frontend server (service.ts)
// serves the build the host made (build.service.ts, the host queue's `t3-frontend` job), signed as the desktop requires;
// the hub's side is the card that gives the URL and the fingerprint, and the reads the T3 fork makes of the hub.
import { Layer } from 'effect';
import { T3FrontendHubController } from './hub.controller.ts';
import { T3FrontendBuildService } from './build.service.ts';
import { T3FrontendApplierController } from './applier.controller.ts';

// The host's side, over the Host (HostContext): the builds and the host API's routes for them.
export const T3FrontendLayer = T3FrontendApplierController.layer.pipe(Layer.provideMerge(T3FrontendBuildService.layer));

// The hub's side: the card's and the fork's routes.
export const T3FrontendHubLayer = T3FrontendHubController.layer;

export { T3FrontendApplierController } from './applier.controller.ts';
export { T3FrontendBuildService, type Build } from './build.service.ts';
export { T3FrontendHubController } from './hub.controller.ts';
export type { HubRead } from './utils/hub-read.ts';
export { T3FrontendService, type Frontend, type FrontendOptions } from './service.ts';
export { BuildFailed, KeyUnreadable, OverlayMissing } from './errors.ts';
export { NOT_IN_RELEASE } from './utils/build.ts';
