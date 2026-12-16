// Adding host jobs. Ids name what a job is about where adding it twice must be a no-op; work that may come again later
// (a cleanup, a network fix) is deduplicated only while one is waiting or running.
import { randomBytes } from 'node:crypto';
import type { Manage } from '@agentlab/core/host';
import { add } from '@agentlab/platform/queue';
import type { Job, Queue } from 'bullmq';
import type { Enqueue, JobRef, NetworkFixData } from '@/core/host-context.ts';
import {
  CHORES,
  convertJob,
  HOST,
  janitorJob,
  joinJob,
  manageJob,
  NETWORK,
  REQUESTS,
  requestJob,
  t3FrontendJob,
} from './defs.ts';
import type { Request } from '@agentlab/platform/requests';

export type Queues = Record<typeof HOST | typeof REQUESTS | typeof CHORES | typeof NETWORK, Queue>;

// null: a job a person cancelled, not added again
const ref = (job: Job | null): JobRef => ({ queue: job?.queueName ?? '', id: job?.id ?? '' });

// A new id in order and never reused: epoch ms, then random (BullMQ refuses ':' in an id).
export function newId(prefix: string, at = Date.now()): string {
  return `${prefix}-${at}-${randomBytes(4).toString('hex')}`;
}

export function enqueueOf(queues: Queues): Enqueue & {
  request: (agent: string, request: Request, legacy?: string) => Promise<JobRef>;
} {
  return {
    manage: async (job: Manage, by: string) =>
      ref(await add(queues[HOST], manageJob, { job, by }, { jobId: newId('manage') })),
    convert: async (disk: string, by: string) =>
      ref(await add(queues[HOST], convertJob, { disk, by }, { jobId: newId('convert') })),
    janitor: async (why: string) =>
      ref(await add(queues[CHORES], janitorJob, { why }, { deduplication: { id: 'janitor' } })),
    // one build at a time: asked again while one waits or runs, it is the same job
    t3Frontend: async (why: string) =>
      ref(await add(queues[CHORES], t3FrontendJob, { why }, { deduplication: { id: 't3-frontend' } })),
    joinNetworks: async (fix: NetworkFixData) =>
      ref(await add(queues[NETWORK], joinJob, fix, { deduplication: { id: `join-${fix.container}` } })),
    request: async (agent: string, request: Request, legacy?: string) =>
      ref(
        await add(
          queues[REQUESTS],
          requestJob,
          { agent, request, ...(legacy ? { legacy } : {}) },
          { jobId: `request-${agent}-${request.id}` },
        ),
      ),
  };
}
