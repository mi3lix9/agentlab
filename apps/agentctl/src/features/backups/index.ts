// Nightly backups and their restore.
import { Layer } from 'effect';
import { BackupsCopyService } from './copy.service.ts';
import { BackupsRunService } from './run.service.ts';
import { BackupsSetsService } from './sets.service.ts';
import { BackupsSqliteService } from './sqlite.service.ts';
import { BackupsVacuumService } from './vacuum.service.ts';

const services = Layer.mergeAll(BackupsSetsService.layer, BackupsCopyService.layer).pipe(
  Layer.provideMerge(BackupsVacuumService.layer.pipe(Layer.provideMerge(BackupsSqliteService.layer))),
);

// The backups' services; need the core and the stacks.
export const BackupsLayer = BackupsRunService.layer.pipe(Layer.provideMerge(services));

export { BackupsCopyService, type BackupsCopy } from './copy.service.ts';
export { BackupsRunService, type BackupsRun } from './run.service.ts';
export { BackupsSetsService, type BackupsSets } from './sets.service.ts';
export { BackupsSqliteService, type BackupsSqlite } from './sqlite.service.ts';
export { BackupsVacuumService, type BackupsVacuum } from './vacuum.service.ts';
export type { Backup, Capped, Done } from './utils/backup.ts';
export * as backup from './utils/backup.ts';
