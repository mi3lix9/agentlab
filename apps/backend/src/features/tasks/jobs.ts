// The tasks' jobs on the turns queue: a message to T3 for a task (its start, a follow-up, an answer to its open
// question), and a message that waited for the turn under way (utils/turn-data.ts defines them). One sent while T3 or the
// agent is down retries instead of being lost. What runs them is utils/turns.ts and utils/waiting.ts; `TasksJobs` is
// what the companion's code that queues them reaches them by.
import { Context, Effect, Layer } from 'effect';
import { serve } from '@/core/companion-runtime.ts';
import { TURNS_QUEUE, turnId, turnJob, waitingId, waitingJob } from './utils/turn-data.ts';

export class TasksJobs extends Context.Service<
  TasksJobs,
  {
    readonly queue: string;
    readonly turn: typeof turnJob;
    readonly waiting: typeof waitingJob;
    // the turn job of one message (its chat-app ts) for a task: queueing it again is a no-op
    readonly turnId: (taskKey: string, ts: string) => string;
    // the job id of a task's waiting message: queueing it again is a no-op
    readonly waitingId: (taskKey: string, ts: string) => string;
  }
>()('agentlab/tasks/TasksJobs', {
  make: Effect.succeed({ queue: TURNS_QUEUE, turn: turnJob, waiting: waitingJob, turnId, waitingId }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

serve(() => TasksJobs.layer);
