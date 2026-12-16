// What the agent tells the Docket service over the link, as a job retried while the link is down.
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';
import { DOCKET } from '@/core/queue.ts';
import { threadLink } from '@/core/utils/job-link.ts';

const RunId = z.string().min(1);
const Pr = z.object({ repo: z.string(), number: z.number(), url: z.string() });

// A mention's state for the Docket service, retried while the link is down. (A run's stage went this way before its
// reports moved to the run's outbox: one left in the queue by an upgrade is sent as the link's report, which reads its
// time in seconds.)
export const docketReport = defineJob({
  queue: DOCKET,
  name: 'docket-report',
  schema: z.discriminatedUnion('kind', [
    z.looseObject({ kind: z.literal('stage'), runId: RunId, stage: z.string(), pr: Pr.optional() }),
    z.object({
      kind: z.literal('mention'),
      mentionId: z.string().min(1),
      seq: z.number().int().min(1).optional(), // none: a job an older agent queued
      state: z.enum(['started', 'answered', 'failed']),
      thread: z.string().optional(),
      reason: z.string().optional(),
    }),
  ]),
  title: (d) =>
    d.kind === 'stage'
      ? `Tell Docket a card's run is now ${d.stage.replaceAll('_', ' ')}`
      : `Tell Docket an @mention was ${d.state === 'started' ? 'taken up' : d.state}`,
  link: (d) =>
    d.kind === 'mention'
      ? threadLink(d.thread ?? '')
      : d.pr
        ? { label: `${d.pr.repo}#${d.pr.number}`, href: d.pr.url }
        : undefined,
  options: { attempts: 20, backoff: { type: 'exponential', delay: 5000 } },
});
