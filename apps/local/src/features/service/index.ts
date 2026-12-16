// The service feature: the instance in the background, under the system's own service manager.
import { ServiceManagerService } from './service.ts';

// The service manager; it needs the core's programs and running store.
export const ServiceLayer = ServiceManagerService.layer;

export { ServiceFailed } from './errors.ts';
export { ServiceManagerService } from './service.ts';
export type { Kind, Started } from './utils/where.ts';
