// What the mention runs work with from the agent's Accounts app (the mentions feature's MentionHostApi): its chats, link,
// job queue and pause. The accounts entry provides the real one; tests give theirs.
import { HALT_CHECK_MS } from '@agentlab/core/docket-model';
import { add } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Pause } from '@/core/pause.ts';
import { DocketQueue } from '@/core/queue.ts';
import { Runner } from '@/core/runner.ts';
import { Shutdown } from '@/core/stopping.ts';
import { safeJobId } from '@/core/utils/ids.ts';
import { ChatsService, realChats } from '@/features/chats/index.ts';
import { records as companions } from '@/features/companions/index.ts';
import { MentionHost, mentionRun, MentionHostUnreachable, type MentionHostApi } from '@/features/mentions/index.ts';
import { HALT_RETRY_MS } from '@/features/runs/index.ts';
import { AgentLinkAgentClient } from './agent.client.ts';
import { docketReport } from './utils/defs.ts';

export class AgentLinkMentionsHostService extends Context.Service<AgentLinkMentionsHostService, MentionHostApi>()(
  'agentlab/agent-link/AgentLinkMentionsHostService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const owners = yield* ChatsService;
      const queue = yield* DocketQueue;
      const { link } = yield* AgentLinkAgentClient;
      const pause = yield* Pause;
      const { signal } = yield* Shutdown;
      const run = (yield* Runner).promise;
      let reports = 0; // a mention's reports, for their job ids
      return {
        ctx,
        chats: realChats(ctx, run),
        owners,
        companions,
        pausedUntil: pause.promise,
        report: async (mentionId, state, extra) => {
          reports += 1;
          const seq = state === 'started' ? 1 : 2; // a run reports its start, then how it ended
          const data = { kind: 'mention' as const, mentionId, seq, state, ...extra };
          await add(queue, docketReport, data, { jobId: `mention-${safeJobId(mentionId)}-${state}-${reports}` });
        },
        mcp: (thread, companion, message) =>
          run(
            Effect.gen(function* mcp() {
              const client = link.client;
              if (!client)
                return yield* new MentionHostUnreachable({ message: 'Docket is not linked to this agent right now' });
              const answer = yield* Effect.promise(() =>
                client.mcp({ thread, ...(companion ? { companion } : {}), message }),
              );
              return answer.message;
            }),
          ),
        stopping: async (m) => {
          await add(queue, mentionRun, m, { jobId: `mention-${safeJobId(m.mentionId)}-stop` });
        },
        pollMs: 5000,
        checkMs: HALT_CHECK_MS,
        retryMs: HALT_RETRY_MS,
        stopped: signal,
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);

  // the mentions feature's host, made of this one
  static readonly asHost = Layer.effect(MentionHost, Effect.service(this)).pipe(Layer.provide(this.layer));
}
