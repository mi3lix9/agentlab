// A companion's @mention on the agent's Docket queue: the job that drives its run (`mentionRun` is its definition, in the
// mentions feature).
import { add, handle, type Handler } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';
import type { z } from 'zod';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { DocketQueue } from '@/core/queue.ts';
import { Runner } from '@/core/runner.ts';
import { safeJobId } from '@/core/utils/ids.ts';
import { MentionsService, mentionRun, stopChatOn, type Mention } from '@/features/mentions/index.ts';

export class AgentLinkMentionsJobs extends Context.Service<
  AgentLinkMentionsJobs,
  {
    // the Docket service's dispatch queued as the run's job, once per mention
    readonly dispatch: (mention: z.input<typeof mentionRun.schema>) => Effect.Effect<void>;
    // the run's job for the docket queue's worker
    readonly handlers: readonly Handler[];
  }
>()('agentlab/agent-link/AgentLinkMentionsJobs', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const queue = yield* DocketQueue;
    const run = (yield* Runner).promise;
    const mentions = yield* MentionsService;
    return {
      dispatch: (mention) =>
        Effect.promise(() => add(queue, mentionRun, mention, { jobId: `mention-${safeJobId(mention.mentionId)}` })),
      handlers: [
        handle(mentionRun, (data, job, cancelled) => {
          stopChatOn(cancelled, ctx, mentions.chats, () => (job.data as { thread?: string }).thread);
          // cancelled by its owner: its machine stops the chat in a job of its own, which sees T3 settle it
          cancelled.addEventListener('abort', () => {
            void run(mentions.cancel(job.data as Mention, String(cancelled.reason))).catch(() => undefined);
          });
          let kept = data;
          return run(
            mentions.run(
              data,
              async (change) => {
                kept = { ...kept, ...change };
                await job.updateData(kept);
              },
              cancelled,
            ),
          );
        }),
      ],
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(MentionsService.layer));
}
