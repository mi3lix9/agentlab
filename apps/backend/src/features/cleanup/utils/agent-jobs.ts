// The agent-worker's jobs, in this agent's own queue (Valkey on /run/agent/queue.sock): keeping the tools and T3 current
// (`tools-update`) and stopping idle orphans (`janitor`), each repeating on a schedule.
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';

// Its own queue in the agent's Valkey: the Accounts app's worker runs the queue `agent`, and a worker fails any job
// it has no handler for.
export const QUEUE = 'tools';

// Both repeat on a schedule: a failed check is tried at the next one, and the last failures say enough.
// (a run that went fine is the schedule's last run, not a job to keep)
const REPEATING = { attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 100 } };

export const toolsUpdate = defineJob({
  queue: QUEUE,
  name: 'tools-update',
  schema: z.object({}),
  title: () => 'Update the tools and move T3 to the installed version',
  options: REPEATING,
});

export const janitorLook = defineJob({
  queue: QUEUE,
  name: 'janitor',
  schema: z.object({}),
  title: () => 'Stop idle orphan processes',
  options: REPEATING,
});

export const JOBS = [toolsUpdate, janitorLook];
export const CHECK_EVERY_MS = 5 * 60_000; // T3 waiting on a busy chat is looked at again this often
export const FIRST_CHECK_MS = 120_000; // T3 starts first
export const JANITOR_EVERY_MS = 60_000;

// What each job does, as a promise the queue's worker waits for.
export interface Work {
  check: () => Promise<unknown>;
  look: () => Promise<unknown>;
}

export interface Timing {
  checkEveryMs: number;
  firstCheckMs: number;
  janitorEveryMs: number;
}

export const TIMING: Timing = {
  checkEveryMs: CHECK_EVERY_MS,
  firstCheckMs: FIRST_CHECK_MS,
  janitorEveryMs: JANITOR_EVERY_MS,
};
