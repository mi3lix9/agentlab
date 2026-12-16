// A Docket run's jobs on the agent's Docket queue: its reconciler's tick and its effects' drain, one job per run (and
// lane) under its id (the runs feature has their definitions), and what a start does for the runs a restart left going.
import { handle, type Handler } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';
import { Runner } from '@/core/runner.ts';
import { again, docketEffects, docketTick, pipelineStall, pipelineStep, RunsService } from '@/features/runs/index.ts';
import { AgentLinkRunsHostService } from './runs-host.service.ts';

export class AgentLinkRunsJobs extends Context.Service<
  AgentLinkRunsJobs,
  {
    // the runs' jobs for the docket queue's worker
    readonly handlers: readonly Handler[];
    // after a start: each Docket run that is not over ticks, and each lane with effects pending drains (an upgrade from
    // before the reconciler left none of its jobs; a crash may have lost a kick)
    readonly sweep: Effect.Effect<void>;
  }
>()('agentlab/agent-link/AgentLinkRunsJobs', {
  make: Effect.gen(function* make() {
    const run = (yield* Runner).promise;
    const runs = yield* RunsService;
    const host = yield* AgentLinkRunsHostService;
    return {
      handlers: [
        handle(docketTick, async (data, job, cancelled) => {
          // cancelled by its owner: the run stops, as its card's Stop does
          cancelled.addEventListener('abort', () => {
            const by = String(cancelled.reason);
            void run(runs.stop(data.runId, by)).catch(() => undefined);
          });
          const next = await run(runs.tick(data.runId), { signal: cancelled });
          await again(job.id, next === undefined ? undefined : Date.now() + next, 'the next look');
        }),
        handle(docketEffects, async (data, job, cancelled) => {
          const due = await run(runs.drain(data.runId, data.lane), { signal: cancelled });
          await again(job.id, due, 'its next try');
        }),
        handle(pipelineStep, (data) => host.kick(data.runId)),
        handle(pipelineStall, (data) => host.kick(data.runId)),
      ],
      sweep: Effect.gen(function* sweep() {
        // a failed run may still be halting its chats
        for (const runId of yield* runs.going) yield* Effect.promise(() => host.kick(runId));
        for (const p of yield* runs.pending) yield* Effect.promise(() => host.drain(p.runId, p.lane));
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(AgentLinkRunsHostService.runsLayer),
    Layer.provide(AgentLinkRunsHostService.layer),
  );
}
