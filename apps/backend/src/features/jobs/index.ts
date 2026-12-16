// The jobs feature: every background job, one system. The host's side keeps the host queue's kinds of job and their
// workers, the schedules, and the sensing loops whose every fix is a job (loop.service.ts); the hub's side is the Jobs
// center across every stack's queues with its controls, and the hub's own queue (pushes and asks to companions); the
// companion's side is the `jobs` commands in chat (the companions feature's utils/job-commands.ts).
import { Layer } from 'effect';
import type { QueueRequest } from '@/features/companions/index.ts';
import { JobsApplierService } from './applier.service.ts';
import { JobsController } from './controller.ts';
import { JobsLoopService } from './loop.service.ts';
import { JobsService } from './service.ts';
import type { Queues as HostQueues } from './utils/enqueue.ts';

// Both sides over the host's queues: the hub's service with its controller, the host's schedules and its loops (the
// loops need the other features' host services and the HostContext).
export const JobsLayer = (queues: HostQueues, queueRequest: QueueRequest) => {
  const applier = JobsApplierService.layer(queues);
  return Layer.mergeAll(
    JobsService.layer,
    JobsController.layer.pipe(Layer.provide(JobsService.layer)),
    applier,
    JobsLoopService.layer(queues, queueRequest).pipe(Layer.provide(applier)),
  );
};

export { JobsApplierController } from './applier.controller.ts';
export { JobsApplierService } from './applier.service.ts';
export { JobsController } from './controller.ts';
export { JobsLoopService } from './loop.service.ts';
export { JobsMigrateService } from './migrate.service.ts';
export { JobsService } from './service.ts';
export { CHORES, CONCURRENCY, DEFS, HOST, manageJob, NETWORK, QUEUES, REQUESTS } from './utils/defs.ts';
export { enqueueOf, type Queues as HostQueues } from './utils/enqueue.ts';
export type { Migrator } from './utils/migrate.ts';
export {
  askJob,
  HOLD_MS,
  holdId,
  Queues,
  whoseData,
  workers,
  type Background,
  type Senders,
  type Whose,
} from './utils/queues.ts';
export { FAILED, handlers, RESULT, STEP } from './utils/worker.ts';
