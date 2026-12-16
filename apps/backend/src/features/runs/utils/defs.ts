// A Docket run's jobs on the agent's Docket queue.
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';
import { DOCKET } from '@/core/queue.ts';

const RunId = z.string().min(1);
const Card = { card: z.string().default(''), cardUrl: z.string().default('') }; // its Docket card (ENG-12) and page

// A Docket run's reconciler (docket/reconcile.ts), one job per run under its id: it looks at the run's chat, files,
// companion hand-over and PR, moves the run, and waits delayed until it looks again; it ends while the run waits on
// its owner, whose answer queues it again.
export const docketTick = defineJob({
  queue: DOCKET,
  name: 'docket-tick',
  schema: z.object({ runId: RunId, ...Card }),
  title: (d) => `Follow ${d.card || `the Docket run ${d.runId}`}`,
  link: (d) => (d.cardUrl ? { label: d.card || 'Docket card', href: d.cardUrl } : undefined),
  options: { attempts: 1000, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: 50 },
});

export const LANE_WORDS = { t3: 'its chats', gh: 'GitHub', link: 'Docket' } as const;
// A Docket run's effects in one lane (docket/effects.ts), in order, one job per run and lane under its id; each effect
// is idempotent, so a job picked up again after a crash does what is left.
export const docketEffects = defineJob({
  queue: DOCKET,
  name: 'docket-effects',
  schema: z.object({ runId: RunId, lane: z.enum(['t3', 'gh', 'link']), ...Card }),
  title: (d) => `Do what ${d.card || `the Docket run ${d.runId}`} owes ${LANE_WORDS[d.lane]}`,
  link: (d) => (d.cardUrl ? { label: d.card || 'Docket card', href: d.cardUrl } : undefined),
  options: { attempts: 1000, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: 50 },
});

// Before the reconciler: one step of a Docket run. A job of it left in the queue by an upgrade only ticks its run.
export const pipelineStep = defineJob({
  queue: DOCKET,
  name: 'pipeline-step',
  schema: z.looseObject({ runId: RunId, step: z.string(), ...Card }),
  title: (d) => `Follow ${d.card || `the Docket run ${d.runId}`} (its ${d.step} step from before an upgrade)`,
  link: (d) => (d.cardUrl ? { label: d.card || 'Docket card', href: d.cardUrl } : undefined),
});

// Before the reconciler: a Docket run's watch on its chat. A job of it left in the queue by an upgrade only ticks its
// run (the stall watch is part of the tick now).
export const pipelineStall = defineJob({
  queue: DOCKET,
  name: 'pipeline-stall',
  schema: z.looseObject({ runId: RunId, ...Card }),
  title: (d) => `Follow ${d.card || `the Docket run ${d.runId}`} (its stall watch from before an upgrade)`,
  link: (d) => (d.cardUrl ? { label: d.card || 'Docket card', href: d.cardUrl } : undefined),
  options: { removeOnComplete: true, removeOnFail: true },
});
