// Agent storage: the disks, their conversion to btrfs, the folders kept in the agents' pool and the disk images. The
// `storage set` command (command.ts) sets the sizes; main.ts imports it by path (apply imports this index, so the index
// cannot import the command).
import { Layer } from 'effect';
import { StorageConvertService } from './convert.service.ts';
import { StorageCopierService } from './copier.service.ts';
import { StorageDiskimagesService } from './diskimages.service.ts';
import { StorageDisksService } from './disks.service.ts';
import { StorageEnsureService } from './ensure.service.ts';
import { StorageEventsService } from './events.service.ts';
import { StorageJobService } from './job.service.ts';
import { StoragePoolfoldersService } from './poolfolders.service.ts';
import { StoragePoolmoveService } from './poolmove.service.ts';
import { StorageShrinkService } from './shrink.service.ts';
import { StorageStagedService } from './staged.service.ts';

// every service of the feature, each wired to those it needs (left to provide: Util, Lock, the stacks' deploy service,
// the agents' folder service)
const leaves = Layer.mergeAll(StorageDisksService.layer, StorageEventsService.layer, StorageCopierService.layer);
const withShrink = StorageShrinkService.layer.pipe(Layer.provideMerge(leaves));
const withParts = Layer.mergeAll(
  StorageEnsureService.layer,
  StorageStagedService.layer,
  StorageConvertService.layer,
  StorageDiskimagesService.layer,
  StoragePoolfoldersService.layer,
).pipe(Layer.provideMerge(withShrink));
const withJob = StorageJobService.layer.pipe(Layer.provideMerge(withParts));
export const StorageLayer = StoragePoolmoveService.layer.pipe(Layer.provideMerge(withJob));

export { StorageConvertService, type StorageConvert } from './convert.service.ts';
export { StorageCopierService, type StorageCopier } from './copier.service.ts';
export { StorageDiskimagesService, type StorageDiskimages } from './diskimages.service.ts';
export { StorageDisksService, type StorageDisks } from './disks.service.ts';
export { StorageEnsureService, type StorageEnsure } from './ensure.service.ts';
export { StorageEventsService, type StorageEvents } from './events.service.ts';
export { StorageJobService, type StorageJob } from './job.service.ts';
export { StoragePoolfoldersService, type PoolPlaces, type StoragePoolfolders } from './poolfolders.service.ts';
export { StoragePoolmoveService, type StoragePoolmove } from './poolmove.service.ts';
export { StorageShrinkService, type StorageShrink } from './shrink.service.ts';
export { StorageStagedService, type StorageStaged } from './staged.service.ts';

export * as convert from './utils/convert.ts';
export * as diskimages from './utils/diskimages.ts';
export * as disks from './utils/disks.ts';
export * as poolfolders from './utils/poolfolders.ts';
export { gib } from './utils/diskimages.ts';
