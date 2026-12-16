// What the watches run on, from the agent's Accounts app: its context and runs.db, its chats, T3, connectors, GitHub,
// the watch queue and workspace (utils/engine.ts WatchDeps). Tests give theirs.
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { AgentBots } from '@/core/bots.ts';
import { Pause } from '@/core/pause.ts';
import { WatchQueue, LookQueue } from '@/core/queue.ts';
import { Runner } from '@/core/runner.ts';
import { Shutdown } from '@/core/stopping.ts';
import { realChats } from '@/features/chats/index.ts';
import { GithubGhClient } from '@/features/github/index.ts';
import { WorkspaceService } from '@/features/workspace/index.ts';
import { WatchesChatsClient } from './chats.client.ts';
import { WatchesFolderService } from './folder.service.ts';
import { WatchesMcpClient } from './mcp.client.ts';
import { WatchesRepository } from './repository.ts';
import { followLogins, type WatchDeps } from './utils/engine.ts';
import { specOf } from './utils/mcp-pool.ts';
import { bullJobs, LOOK, WATCH } from './utils/watch-jobs.ts';

export class WatchesHostService extends Context.Service<WatchesHostService, WatchDeps>()(
  'agentlab/watches/WatchesHostService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const bots = yield* AgentBots;
      const repository = yield* WatchesRepository;
      const folders = yield* WatchesFolderService;
      const mcp = yield* WatchesMcpClient;
      const { chats: t3 } = yield* WatchesChatsClient;
      const gh = yield* GithubGhClient;
      const watchQueue = yield* WatchQueue;
      const lookQueue = yield* LookQueue;
      const workspace = yield* WorkspaceService;
      const pause = yield* Pause;
      const stopping = yield* Shutdown;
      const run = (yield* Runner).promise;
      const jobs = bullJobs({ [WATCH]: watchQueue, [LOOK]: lookQueue });
      followLogins(ctx, jobs);
      return {
        ctx,
        repo: repository.store,
        files: folders.files,
        chats: realChats(ctx, run),
        t3,
        mcp: mcp.pool((server) => specOf(ctx, server)),
        gh: gh.promise,
        jobs,
        workspace: workspace.plain,
        hasBot: bots.has,
        pausedUntil: pause.promise,
        pollMs: 5000,
        stopped: stopping.signal,
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        WatchesChatsClient.layer,
        WatchesRepository.layer,
        WatchesFolderService.layer,
        WatchesMcpClient.layer,
      ),
    ),
  );
}
