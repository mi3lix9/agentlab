// The events feature: the activity log, one file the host writes and the hub and agentctl read through it.
import { Layer } from 'effect';
import { EventsLogService } from './log.service.ts';
import { EventsService } from './service.ts';

// Over the activity log in `dir` (the watcher's folder).
export const EventsLayer = (dir: string) => EventsService.layer.pipe(Layer.provide(EventsLogService.layer(dir)));

export { EventsApplierController } from './applier.controller.ts';
export { EventsLogService, type NewEvent } from './log.service.ts';
export { EventsService } from './service.ts';
export { eventSink } from './utils/sink.ts';
