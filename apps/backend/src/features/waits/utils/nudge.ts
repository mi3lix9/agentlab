// A wait as the hub lists it (a nudge): its machine's state, with its timer's (the resume job's) tries and outcome.
import type { Job } from 'bullmq';
import type { z } from 'zod';
import type { Nudge } from '@agentlab/core/accounts';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import type { Wait } from '@/features/waits/schema.ts';
import type { resume } from './resume.ts';

export const LISTED = ['delayed', 'waiting', 'active', 'completed', 'failed'] as const;
export type Listed = (typeof LISTED)[number];
export const SETTLED = 'settled: '; // a dropped nudge's note, before why its chat is settled

type ResumeData = z.output<typeof resume.schema>;

const seconds = (ms: number | null): number | null => (ms === null ? null : ms / 1000);

// The wait's times, in the seconds the hub shows.
export function timesOf(w: Wait): Pick<Nudge, 'stopped' | 'resets_at' | 'due'> {
  return { stopped: w.stoppedMs / 1000, resets_at: seconds(w.resetsMs), due: w.dueMs / 1000 };
}

// What the hub shows of the wait's state: resumed is sent, cancelled is dropped, once the job has finished and says why
// (its note); until then, as one still open: scheduled, failed once T3 has refused its "continue", and gave_up once its
// timer (the job, read from the list `bull`) is out of tries. A wait kept before it had the resetting state shows its
// tries the same way.
function stateOf(wait: Wait, job: Job, bull: Listed): Nudge['state'] {
  if (bull === 'completed' && wait.state === 'resumed') return 'sent';
  if (bull === 'completed' && wait.state === 'cancelled') return 'dropped';
  if (bull === 'failed') return 'gave_up';
  return job.attemptsMade > 0 ? 'failed' : 'scheduled';
}

// bull: the list the job was read from (asking for its state afterwards could see a later one than its fields).
export function nudgeOf(job: Job, bull: Listed, data: ResumeData, wait: Wait): Nudge {
  const result: unknown = job.returnvalue;
  let note = '';
  if (bull === 'completed') note = isRecord(result) ? str(result['note']) : '';
  else if (bull === 'failed' || job.attemptsMade > 0) note = job.failedReason;
  const state = stateOf(wait, job, bull);
  return {
    run: data.run,
    thread: data.thread,
    title: data.title,
    ...timesOf(wait),
    state,
    at: (job.finishedOn ?? job.processedOn ?? job.timestamp) / 1000,
    tries: job.attemptsMade,
    note,
    by: data.by,
  };
}

// What a finished "Nudge now" says to the hub: '' when it was sent, else why there was nothing to send.
export function nudgedSaid(result: unknown): string {
  if (isRecord(result) && result['outcome'] === 'sent') return '';
  const note = isRecord(result) ? str(result['note']) : '';
  return note.startsWith(SETTLED)
    ? `the chat is settled (${note.slice(SETTLED.length)}); there's nothing to send`
    : "the chat went on before it; there's nothing to send";
}
