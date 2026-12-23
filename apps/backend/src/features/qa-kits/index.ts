// The QA kits feature: the owner's repositories with the scripts that bring each app up for a review's QA, and the chat
// that makes one from the old reviews (its contract and prompt are @agentlab/platform/review's).
import { Layer } from 'effect';
import { QaKitsController } from './controller.ts';
import { QaKitsFoldersService } from './folders.service.ts';
import { QaKitsHostService } from './host.service.ts';
import { QaKitsJobs } from './jobs.ts';
import { QaKitsRepository } from './repository.ts';
import { QaKitsService } from './service.ts';

export const QaKitsLayer = Layer.mergeAll(QaKitsController.layer, QaKitsJobs.layer).pipe(
  Layer.provideMerge(QaKitsService.layer),
  Layer.provide(Layer.mergeAll(QaKitsRepository.layer, QaKitsFoldersService.layer, QaKitsHostService.layer)),
);

export { QaKitsController, QaKitsFoldersService, QaKitsJobs, QaKitsRepository, QaKitsService };
export { type QaKitRun } from './repository.ts';
export { qaKitRuns } from './schema.ts';
export { type KitChats, type QaKitHost, type RepoProject } from './utils/deps.ts';
export { outcomeOf, type Outcome } from './utils/outcome.ts';
