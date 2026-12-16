// The storage feature: disk usage and the one disk budget. The host's side measures them (usage.json: stored, on-disk
// sizes, and one "used" figure), alerts as they fill and refuses heavy work past the budget; the hub's side is the
// Storage page and its buttons (the disks as the other screens read them are src/core/utils/disks.ts).
import { Layer } from 'effect';
import { StorageController } from './controller.ts';
import { StorageService } from './service.ts';

// What the hub's side needs.
export const StorageLayer = Layer.mergeAll(StorageService.layer, StorageController.layer);

export { StorageApplierController } from './applier.controller.ts';
export { StorageApplierService } from './applier.service.ts';
export { StorageController } from './controller.ts';
export { StorageDisksService } from './disks.service.ts';
export { StorageService } from './service.ts';
export { StorageStoredService } from './stored.service.ts';
export {
  budgetRefusal,
  heavyRefusals,
  hostAgentFolder,
  lastBudget,
  MOUNTS,
  measuredBudget,
  saveUsage,
  scannedRows,
  sharesOf,
  startScan,
  usageOf,
  type Share,
  type StorageState,
} from './utils/storage.ts';
