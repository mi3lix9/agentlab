// Runs the waiting job, and carries over what the Python companion left waiting.
import { handle } from '@agentlab/platform/queue';
import { followUp } from './follow-up.ts';
import { cases, isOwner } from './host.ts';
import * as machine from './lifecycle.ts';
import * as jobs from './runner.ts';
import { save, state, taskOf } from './state.ts';
import { waitingId, waitingJob } from './turn-data.ts';

jobs.register(
  handle(waitingJob, async ({ task: k, waiting }) => {
    const task = taskOf(k);
    if (!task) return;
    if (isOwner(waiting.by)) await cases.ask(task, waiting.text, waiting.files, waiting.ts);
    else await followUp(task, waiting.text, waiting.files, waiting.ts, 'thread', waiting.by);
  }),
);

// First start after the Python companion: what waited for a turn that had already ended when it stopped (Python sent
// it on a thread of its own right after the turn's end) becomes a waiting job, and leaves the task's queue only once
// that job is queued. Python kept no record of a start or a send in flight (they were blocking calls), so nothing else
// is pending. -> the tasks whose waiting message went.
export async function migrateTurns(): Promise<string[]> {
  const moved: string[] = [];
  for (const [k, task] of Object.entries(state.tasks)) {
    const waiting = task.queue?.[0];
    if (machine.running(task) || !waiting) continue;
    await jobs.enqueue(waitingJob, { task: k, waiting }, { jobId: waitingId(k, waiting.ts) });
    cases.nextInLine(task); // out of the queue: the job has it
    save();
    moved.push(k);
  }
  return moved;
}
