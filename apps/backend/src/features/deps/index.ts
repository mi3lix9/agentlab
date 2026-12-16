// The dependency upgrade: the host's daily job and what it left for the hub, over the host's folders.
import { DepsService } from './service.ts';

export const DepsLayer = DepsService.layer;

export { DepsService } from './service.ts';
export { SOURCES } from './utils/sources.ts';
export type { Advanced, DepsEnv } from './utils/upgrade.ts';
