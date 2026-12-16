// The ping job's definition and data (jobs.ts runs it): one job per provider instance on the agent's queue.
import { z } from 'zod';
import { KeepalivePing } from '@agentlab/core/keepalive';
import { defineJob } from '@agentlab/platform/queue';
import { AGENT } from '@/core/queue.ts';

export const PingData = z.object({
  instance: z.string().min(1), // T3's provider instance
  last: KeepalivePing.nullable().default(null),
  tries: z.number().default(0), // failed pings in a row
});
export type PingData = z.infer<typeof PingData>;

export const usagePing = defineJob({
  queue: AGENT,
  name: 'usage-ping',
  schema: PingData,
  title: (d) => `Keep the usage window of ${d.instance} running`,
  // it never fails: a failed ping is recorded and tried again later, so the job lives on
  options: { attempts: 1, removeOnComplete: true, removeOnFail: 50 },
});
