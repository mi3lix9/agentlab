// A task's retry record: the automatic "continue" a failed run may get (waits.ts), reset by every new turn.
import type { Retry, Task } from './shapes.ts';

// The task's retry record (fsm RETRY).
export function retryOf(task: Task): Retry {
  if (!task.retry) resetRetry(task);
  return task.retry as Retry;
}

// No retry pending and none used: a new turn, or a usage-limit pause (which is not retried).
export function resetRetry(task: Task): void {
  task.retry = { state: 'idle', count: 0, at: 0 };
}
