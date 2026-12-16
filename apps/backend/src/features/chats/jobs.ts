// The chats' job on the agent's queue: a finished PR review's chat letting go of its worktrees (`release` is its
// definition, in utils/defs.ts).
import { add, handle, type Handler } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';
import { AgentQueue } from '@/core/queue.ts';
import { Runner } from '@/core/runner.ts';
import { safeJobId } from '@/core/utils/ids.ts';
import { ChatsTriageService } from './triage.service.ts';
import { release } from './utils/defs.ts';

export class ChatsJobs extends Context.Service<
  ChatsJobs,
  {
    // the release job for the agent queue's worker
    readonly handlers: readonly Handler[];
    // a finished review's chat is to let go of its worktrees (one job per chat while it waits or runs)
    readonly releasing: (thread: string) => Promise<void>;
  }
>()('agentlab/chats/ChatsJobs', {
  make: Effect.gen(function* make() {
    const triage = yield* ChatsTriageService;
    const queue = yield* AgentQueue;
    const run = (yield* Runner).promise;
    return {
      handlers: [handle(release, (data) => run(triage.release(data.thread)))],
      releasing: async (thread) => {
        await add(queue, release, { thread }, { jobId: `release-${safeJobId(thread)}` });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ChatsTriageService.layer));
}
