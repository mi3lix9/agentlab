// The reviews' jobs, on the companion's own queue: a review asked for (`review`, holding one of "Reviews at a time" until it
// ends), the batch's one report once all of its reviews ended (`review-batch`, the parent of the batch's review jobs), and a
// Docket card's pull request handed over by the agent (`handover`). The handlers that run them are in utils/.
import { prUrl } from '@agentlab/core/pull-rules';
import { defineJob } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';
import { z } from 'zod';
import { Origin } from './utils/shapes.ts';
import { taskChat } from './utils/host.ts';

export const REVIEWS_QUEUE = 'reviews'; // PR reviews and review batches; its global concurrency is "Reviews at a time"
export const HANDOVERS_QUEUE = 'handovers';

export const ReviewData = z.object({
  id: z.string(),
  repo: z.string(),
  number: z.number().int(),
  origin: Origin.nullable(),
  task: z.string().optional(), // the review task, once its chat started (a re-run follows it, never starts another)
});

export const reviewJob = defineJob({
  queue: REVIEWS_QUEUE,
  name: 'review',
  schema: ReviewData,
  title: (d) => `Review ${d.id}`,
  // its chat once it started, else the PR
  link: (d) => taskChat(d.task) ?? { label: d.id, href: prUrl(d) },
});

export const BatchData = z.object({ first: z.string() });

export const batchJob = defineJob({
  queue: REVIEWS_QUEUE,
  name: 'review-batch',
  schema: BatchData,
  title: () => 'Report on the batch of PR reviews once all are done',
});

export const HandoverData = z.object({
  id: z.string(),
  kind: z.enum(['review']),
  repo: z.string(),
  number: z.number().int(),
  asked: z.string().optional(), // when its review was asked for (a re-run of the job follows it, never asks again)
});
export type HandoverData = z.output<typeof HandoverData>;

export const handoverJob = defineJob({
  queue: HANDOVERS_QUEUE,
  name: 'handover',
  schema: HandoverData,
  title: (d) => `Review ${d.repo}#${d.number} for Docket`,
  link: (d) => ({ label: `${d.repo}#${d.number}`, href: prUrl(d) }),
});

// The jobs the reviews queue and run.
export class ReviewsJobs extends Context.Service<
  ReviewsJobs,
  { readonly defs: readonly [typeof reviewJob, typeof batchJob, typeof handoverJob] }
>()('agentlab/reviews/ReviewsJobs', {
  make: Effect.succeed({ defs: [reviewJob, batchJob, handoverJob] as const }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
