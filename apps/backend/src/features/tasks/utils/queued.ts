// The tasks' jobs as the companion's code reaches them.
import { Effect } from 'effect';
import { useService } from '@/core/companion-runtime.ts';
import { TasksJobs } from '@/features/tasks/jobs.ts';

export const queued = () => useService(TasksJobs, (j) => Effect.succeed(j));
