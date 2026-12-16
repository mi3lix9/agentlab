// Which tasks the companion keeps in memory: the ones followed, and every one something still watches or waits on. A
// finished task nothing does either for stays in companion.db alone and is read from it when asked for (state.taskOf).
import type { ItemState } from '@agentlab/core/companion-model';
import { DAY_MS, epochMs } from '@agentlab/platform/utils/time';
import type { Task } from './shapes.ts';

export const FOLLOW_FOR_MS = 3 * DAY_MS; // how long a finished task's chat is watched for a turn started in T3

// What of a record decides whether it is followed or kept.
export type Watched = Pick<
  Task,
  | 'start'
  | 'ended'
  | 'turn'
  | 'case'
  | 'mirror'
  | 'owner_dm'
  | 'moved'
  | 'queue'
  | 'paused'
  | 'retry'
  | 'poll'
  | 'question'
>;

// The sensing pass looks at this task: its turn runs, or it began or ended within FOLLOW_FOR_MS. Older finished tasks
// are left alone; a new turn of theirs (cases.ask, followUp) makes them running again.
export function followed(task: Watched, at: number): boolean {
  const start = task.start || '';
  const ended = task.ended || '';
  const last = start > ended ? start : ended;
  return task.turn?.state === 'running' || at - epochMs(last) < FOLLOW_FOR_MS; // lifecycle.running's own test
}

// Nothing of the record watches this task: it is not followed, and has no case, thread it moved to, queue, pause, retry
// under way, poll or question.
export function idle(task: Watched, at: number): boolean {
  return (
    !followed(task, at) &&
    !task.case &&
    !task.mirror &&
    !task.owner_dm &&
    !task.moved &&
    !task.queue?.length &&
    !task.paused &&
    (!task.retry || task.retry.state === 'idle') &&
    !task.poll &&
    !task.question
  );
}

// The states of a ledger item that is still open: received and not acted on, awaiting the owner, or approved and not sent.
export const OPEN_ITEMS: readonly ItemState[] = ['received', 'awaiting_owner', 'approved'];

// Idle, and no ledger item is open: kept in memory only while something asks for it.
export function settled(task: Task, at: number): boolean {
  return idle(task, at) && !task.items?.some((i) => OPEN_ITEMS.includes(i.state));
}
