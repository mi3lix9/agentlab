// The overview feature, the hub's side: the menu, Home, the live board, the activity feed and search, the cases
// waiting on a person, and the changes of the services upstream, told to every open tab. A read model over the other
// features: it stores nothing.
import { Layer } from 'effect';
import { OverviewChangesService } from './changes.service.ts';
import { OverviewController } from './controller.ts';

export const OverviewLayer = Layer.mergeAll(OverviewChangesService.layer, OverviewController.layer);

export { OverviewController } from './controller.ts';
export { displayKey, importHubFiles, KEPT_FOLDER, type ImportOptions } from './migrations/hub-files.ts';
export { EVENTS_EVERY, EVENTS_FOR, OverviewEventsController, type EventsOptions } from './events.controller.ts';
export { OverviewChangesService, type ChangesApi } from './changes.service.ts';
export type { Kept, Told } from './utils/types.ts';
export { screensOf } from './utils/told.ts';
export {
  ACTIVITY_FILTERS,
  ACTIVITY_PAGE,
  activity,
  changes,
  nav,
  now,
  overview,
  search,
  SEARCH_EACH,
  waitingCases,
} from './utils/screens.ts';
