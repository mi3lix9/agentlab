// The service's queues on the person's Valkey: inbound events into `channel-in.<companion>` (job id
// `<channel>.<conversation>.<app event id>`, so a replay or a re-delivery never queues twice; the companion's one worker
// keeps the order), and each companion's sends to a channel from `channel-out.<channel>.<companion>` (job id the
// companion's key, so a retry never sends twice). Only that companion's Valkey user may write there, so the queue a send
// came from is who sent it. These are the jobs' definitions; jobs.ts runs them.
import {
  INBOUND_JOB,
  inboundQueue,
  Inbound,
  Outbound,
  OUTBOUND_JOB,
  OUTBOUND_TRIES,
  outboundQueue,
} from '@agentlab/core/channels';
import { defineJob, type JobDef } from '@agentlab/platform/queue';

export function inboundJob(companion: string): JobDef<typeof Inbound> {
  return defineJob({
    queue: inboundQueue(companion),
    name: INBOUND_JOB,
    schema: Inbound,
    title: (d) => `${d.kind} on ${d.channel}`,
  });
}

export function outboundJob(channel: string, companion: string): JobDef<typeof Outbound> {
  return defineJob({
    queue: outboundQueue(channel, companion),
    name: OUTBOUND_JOB,
    schema: Outbound,
    title: (d) => `${d.send.op} by ${companion}`,
    options: { ...OUTBOUND_TRIES, backoff: { ...OUTBOUND_TRIES.backoff } },
  });
}
