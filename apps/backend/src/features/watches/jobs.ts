// The watches' workers on their two queues (`watch`, and `watch-look` for the looks into claims) and the close of the
// connectors' MCP servers their checks read.
import type { ConnectionOptions, Worker } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { WatchesHostService } from './host.service.ts';
import { watchWorkers } from './utils/watch-jobs.ts';

export class WatchesJobs extends Context.Service<
  WatchesJobs,
  {
    // the workers over the Valkey `connection`
    readonly workers: (connection: ConnectionOptions) => Worker[];
    // the MCP servers the checks left open are closed
    readonly closing: Effect.Effect<void>;
  }
>()('agentlab/watches/WatchesJobs', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const host = yield* WatchesHostService;
    return {
      workers: (connection) => watchWorkers(ctx, host, connection),
      closing: Effect.promise(() => host.mcp.close()),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
