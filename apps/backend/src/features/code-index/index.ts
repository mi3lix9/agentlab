// The code index feature: the switch for the codebase-memory server every chat can ask, the jobs that keep each
// repository's index current, and what the index is doing.
import { Layer } from 'effect';
import { CodeIndexJobs } from './jobs.ts';
import { CodeIndexService } from './service.ts';

// What the Accounts entry needs: the agent's context and its index queue.
export const CodeIndexLayer = Layer.mergeAll(CodeIndexService.layer, CodeIndexJobs.layer);

export { codeIndex, CODE_INDEX, codeIndexNightly, CodeIndexJobs } from './jobs.ts';
export { CodeIndexService } from './service.ts';
export * as codeindex from './utils/codeindex.ts';
export { clearIndexQueue, due, enqueue, health, projects, runIndex, scheduleNightly, status } from './utils/job.ts';
