// What a Docket run works with from the agent's Accounts app (the runs feature's PipelineDeps): its context and runs.db,
// chats, link, queue, pause, workspace and model calls. The accounts entry provides the real one; tests give theirs.
import { STALL_MS } from '@agentlab/core/docket-model';
import { askRung } from '@agentlab/platform/review/triage';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Database } from '@/core/database.ts';
import { Pause } from '@/core/pause.ts';
import { DocketQueue } from '@/core/queue.ts';
import { Runner } from '@/core/runner.ts';
import { safeJobId } from '@/core/utils/ids.ts';
import { ChatsTriageService, realChats } from '@/features/chats/index.ts';
import { records as companions } from '@/features/companions/index.ts';
import { GithubGhClient } from '@/features/github/index.ts';
import {
  cardOf,
  docketEffects,
  docketTick,
  liveLayer,
  PICKUP_MS,
  RunsRepository,
  RunsService,
  schedule,
  type PipelineDeps,
} from '@/features/runs/index.ts';
import { WorkspaceService } from '@/features/workspace/index.ts';
import { AgentLinkAgentClient } from './agent.client.ts';

export class AgentLinkRunsHostService extends Context.Service<AgentLinkRunsHostService, PipelineDeps>()(
  'agentlab/agent-link/AgentLinkRunsHostService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const db = yield* Database;
      const queue = yield* DocketQueue;
      const { link } = yield* AgentLinkAgentClient;
      const pause = yield* Pause;
      const gh = yield* GithubGhClient;
      const triage = yield* ChatsTriageService;
      const repo = yield* RunsRepository;
      const workspace = (yield* WorkspaceService).plain;
      const run = (yield* Runner).promise;
      // its Docket card, for people reading a run's jobs
      const card = (runId: string) => run(Effect.map(repo.row(runId), cardOf));
      return {
        ctx,
        db,
        chats: realChats(ctx, run),
        gh: gh.promise,
        kick: async (runId, delayMs = 0) =>
          schedule(queue, docketTick, `tick-${safeJobId(runId)}`, { runId, ...(await card(runId)) }, delayMs),
        drain: async (runId, lane, delayMs = 0) =>
          schedule(
            queue,
            docketEffects,
            `fx-${safeJobId(runId)}-${lane}`,
            { runId, lane, ...(await card(runId)) },
            delayMs,
          ),
        link: () => link.client,
        role: (handle) => {
          const c = handle ? companions.find(ctx, handle) : undefined;
          return c ? { name: c.name, role: c.role, prompt: c.prompt } : undefined;
        },
        hasBot: () => companions.hasBot(ctx),
        pausedUntil: pause.promise,
        workspace,
        ask: async (prompt) => {
          const r = await run(triage.triage(prompt));
          return r.ok ? r.text : '';
        },
        rung: (prompt, rung) => askRung((p, tier, effort) => run(triage.triage(p, tier, effort)), prompt, rung),
        modelSettings: () => ctx.t3.modelSettings(),
        pollMs: 5000,
        pickupMs: PICKUP_MS,
        companionWaitMs: 3 * HOUR_MS,
        stallMs: STALL_MS,
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsRepository.layer));

  // the runs' service, on what the host gives it (the live services built from it)
  static readonly runsLayer = Layer.unwrap(
    Effect.map(Effect.service(this), (host) => RunsService.layer.pipe(Layer.provide(liveLayer(host)))),
  ).pipe(Layer.provide(this.layer));
}
