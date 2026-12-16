// What the host's dependency upgrades left for status and doctor: the last run and the packages held back.
import { DepsService } from './service.ts';

// The dependencies service; needs the core and the stacks' pins.
export const DepsLayer = DepsService.layer;

export { DepsService, type Deps } from './service.ts';
export type { Dependencies, Held } from './utils/deps.ts';
export * as deps from './utils/deps.ts';
