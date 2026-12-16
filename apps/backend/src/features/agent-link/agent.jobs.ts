// What the agent's end of the Docket link does in the background: the reports of a mention's state it owes the service
// (jobs on the Docket queue, retried while the link is down) and the repositories it tells it of.
import { handle, type Handler } from '@agentlab/platform/queue';
import { Context, Effect, Layer, Ref } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { every } from '@/core/utils/loop.ts';
import { WorkspaceService } from '@/features/workspace/index.ts';
import { AgentLinkAgentClient } from './agent.client.ts';
import { AgentUnreachable } from './errors.ts';
import { AgentLinkHandlersService } from './handlers.service.ts';
import { docketReport } from './utils/defs.ts';

export class AgentLinkAgentJobs extends Context.Service<
  AgentLinkAgentJobs,
  {
    // the report job for the docket queue's worker
    readonly handlers: readonly Handler[];
    // each minute: a repository cloned into the workspace or removed from it reaches the Docket service
    readonly repositories: Effect.Effect<never>;
  }
>()('agentlab/agent-link/AgentLinkAgentJobs', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const { link } = yield* AgentLinkAgentClient;
    const handlers = yield* AgentLinkHandlersService;
    const workspace = yield* WorkspaceService;
    const told = yield* Ref.make('');
    const unlinked = new AgentUnreachable({ message: 'Docket is not linked to this agent right now' });
    return {
      handlers: [
        handle(docketReport, (data) =>
          run(
            Effect.gen(function* report() {
              const client = link.client;
              if (!client) return yield* unlinked;
              if (data.kind === 'stage') {
                const { kind: _kind, ...report } = data;
                yield* Effect.promise(() => client.report(report));
              } else {
                const { kind: _kind, ...state } = data;
                yield* Effect.promise(() => client.mention(state));
              }
            }),
          ),
        ),
      ],
      repositories: every(
        60_000,
        Effect.gen(function* repositories() {
          const client = link.client;
          if (!client) return;
          const now = JSON.stringify(yield* workspace.repos);
          if (now === (yield* Ref.get(told))) return;
          yield* Effect.promise(() => handlers.tell(client));
          yield* Ref.set(told, now);
        }),
        (error) => {
          ctx.log.warn('telling Docket our repositories failed:', error);
        },
      ),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
