// The waits feature: chats a usage limit stopped, their waits (runs.db's waits) and the resume jobs that time them.
import { Layer } from 'effect';
import { WaitsController } from './controller.ts';
import { WaitsJobs } from './jobs.ts';
import { WaitsPauseService } from './pause.service.ts';
import { WaitsService } from './service.ts';

// What the waits need from the process: the agent's context, the database, the agent queue, T3 and the runner.
export const WaitsLayer = Layer.mergeAll(
  WaitsService.layer,
  WaitsController.layer,
  WaitsJobs.layer,
  WaitsPauseService.layer,
);

export { WaitsPauseService };
export { WaitsRuntimeHostService } from './runtime-host.service.ts';

export { waits, type Wait } from './schema.ts';
export { isOpen, waitMachine, WAIT_STATES, type WaitEvent, type WaitState } from './machine.ts';
export { NudgeRefused } from './errors.ts';
export { WaitsRepository } from './repository.ts';
export { CANCELLED, DROPPED, KEEP_MS, WaitsService, type Cancelled, type Outcome, type ResumeData } from './service.ts';
export { WaitsController } from './controller.ts';
export { MAX_TRIES, resume, WaitsJobs } from './jobs.ts';
export * as migrateAccounts from './migrations/accounts.ts';
export { dueMsOf, SCAN_MS } from './utils/delay.ts';
export { jobId } from './utils/ids.ts';
export { moveWait } from './utils/moves.ts';
export { postpone } from './utils/postpone.ts';
export type { Stopped } from './utils/stopped.ts';
export { SETTLED } from './utils/nudge.ts';
