// The usage window ping's job, on the agent's queue: one per provider instance under its id, which runs its ping and
// delays itself to the next one (its data keeps the last ping and the failures in a row, which the hub shows).
// `usagePing` is its definition (the Accounts app registers it); `KeepaliveJobs` is what it does when it runs.
import { delayUntil, handle, type Handler } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { every } from '@/core/utils/loop.ts';
import { KeepaliveDepsService } from './deps.service.ts';
import { KeepaliveService } from './service.ts';
import { step } from './utils/keepalive.ts';
import { usagePing, type PingData } from './utils/ping-job.ts';

export { PingData, usagePing } from './utils/ping-job.ts';

const FOLLOW_MS = 60_000;

export class KeepaliveJobs extends Context.Service<
  KeepaliveJobs,
  {
    // One ping and what follows: the job's data after it and when it runs next (epoch ms; null: the job ends)
    readonly ping: (data: PingData) => Effect.Effect<{ data: PingData; next: number | null }>;
    // the ping job's handler for the agent queue's worker: pings, then delays itself to the next one
    readonly handlers: readonly Handler[];
    // each minute: the jobs follow the switch and T3's providers
    readonly following: Effect.Effect<never>;
  }
>()('agentlab/keepalive/KeepaliveJobs', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const deps = yield* KeepaliveDepsService;
    const service = yield* KeepaliveService;
    const ping = (data: PingData) => Effect.promise(() => step(deps, data));
    return {
      ping,
      handlers: [
        handle(usagePing, async (data, job) => {
          const done = await run(ping(data));
          await job.updateData(done.data);
          if (done.next !== null) await delayUntil(done.next, 'the next ping');
        }),
      ],
      following: every(FOLLOW_MS, service.follow, (error) => {
        ctx.log.warn('following the usage window pings failed:', error);
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(KeepaliveDepsService.layer),
    Layer.provide(KeepaliveService.layer),
  );
}
