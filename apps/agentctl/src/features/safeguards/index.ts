// What keeps the host healthy: earlyoom, the systemd safeguards, the cleaning of Docker and the WSL host's Windows tasks.
// The services do each one's work (apply calls them); what they are made of is in utils/.
import { Layer } from 'effect';
import { SafeguardsEarlyoomService, type EarlyoomHost } from './earlyoom.service.ts';
import { SafeguardsStoragegcService, type StoragegcHost } from './storagegc.service.ts';
import { SafeguardsUnitsService, type UnitsHost } from './units.service.ts';
import { SafeguardsWslhostService, type WslHost } from './wslhost.service.ts';

export {
  SafeguardsEarlyoomService,
  SafeguardsStoragegcService,
  SafeguardsUnitsService,
  SafeguardsWslhostService,
  type EarlyoomHost,
  type StoragegcHost,
  type UnitsHost,
  type WslHost,
};
export type { SafeguardsEarlyoom } from './earlyoom.service.ts';
export type { SafeguardsStoragegc } from './storagegc.service.ts';
export type { SafeguardsUnits } from './units.service.ts';
export type { SafeguardsWslhost } from './wslhost.service.ts';

export * as earlyoom from './utils/earlyoom.ts';
export * as safeguards from './utils/safeguards.ts';
export * as storagegc from './utils/storagegc.ts';
export * as wslhost from './utils/wslhost.ts';

// the services of the feature (left to provide: Util, Verified, the storage's disks service, the host agent's files
// service)
const gc = SafeguardsStoragegcService.layer.pipe(Layer.provideMerge(SafeguardsWslhostService.layer));
export const SafeguardsLayer = Layer.mergeAll(SafeguardsEarlyoomService.layer, SafeguardsUnitsService.layer).pipe(
  Layer.provideMerge(gc),
);
