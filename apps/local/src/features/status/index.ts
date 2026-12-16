// The status feature: whether the instance runs, its address, and stopping, rotating or removing it.
import { Layer } from 'effect';
import { HubLayer } from '@/features/hub/index.ts';
import { ServiceLayer } from '@/features/service/index.ts';
import { SetupLayer } from '@/features/setup/index.ts';
import { StatusService } from './service.ts';

// The status service, with what it acts through; it needs the core.
export const StatusLayer = StatusService.layer.pipe(Layer.provide(Layer.mergeAll(HubLayer, ServiceLayer, SetupLayer)));

export { StatusRefused } from './errors.ts';
export { StatusService, type Removed, type Rotation, type StatusFailed } from './service.ts';
