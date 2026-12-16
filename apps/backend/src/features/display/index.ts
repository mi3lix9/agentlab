// The display feature: what the page shows, per item, whether the hub is presenting, and what a viewer may be shown; and
// the hub's JSON API as one table of every feature's routes, each resolved against the viewer's scope.
import { Layer } from 'effect';
import { DisplayApiController } from './api.controller.ts';
import { DisplayController } from './controller.ts';
import { DisplayService } from './service.ts';
import { DisplayViewerService, type ViewerOptions } from './viewer.service.ts';

// What the display needs from the hub: its database (hub.db) and the hub's base.
export const DisplayLayer = Layer.mergeAll(DisplayService.layer, DisplayController.layer);

// The HTTP shell over it: who is asking (from the options: the gate's key and the hub's services) and the API's dispatch.
export const DisplayApiLayer = (options: ViewerOptions) =>
  DisplayApiController.layer.pipe(Layer.provideMerge(DisplayViewerService.layer(options)));

export { DisplayApiController, type ApiOptions } from './api.controller.ts';
export { DisplayController } from './controller.ts';
export { displaySettings } from './utils/page.ts';
export { HubForbidden, HubNotFound, UnknownSetting } from './errors.ts';
export { DisplayRepository } from './repository.ts';
export { display, displayState } from './schema.ts';
export { DisplayService } from './service.ts';
export { DisplayViewerService, type ViewerOptions } from './viewer.service.ts';
export type { DisplayApi } from './utils/api.ts';
export {
  agentKey,
  companionKey,
  COMPANION_PARTS,
  items,
  MODES,
  modeOf,
  visible,
  type Display,
  type Item,
  type Mode,
} from './utils/items.ts';
export { identityOf } from './utils/identity.ts';
export { resolveRoute } from './utils/resolve.ts';
export { COMPANION_OWN, OWN, route, type Handler, type Json, type Method, type Route } from './utils/routes.ts';
export type { View, ViewServices } from './utils/view.ts';
export {
  as,
  inScope,
  mine,
  mineChannel,
  mineCompanion,
  mineSecret,
  person,
  seesTheAgent,
  shown,
  shownCompanion,
  shownProfiles,
  type Ctx,
} from './utils/scope.ts';
