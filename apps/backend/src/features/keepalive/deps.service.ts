// What the usage window pings ask of this agent: T3's providers and their quick tier, the sign-ins, the account pool's
// usage data, the headless model call and the switch's file.
import { levelOf } from '@agentlab/core/models';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { ChatsTriageService, HEADLESS } from '@/features/chats/index.ts';
import { SignInsService } from '@/features/sign-ins/index.ts';
import { isOn, turn, type Deps } from './utils/keepalive.ts';
import { resetOf, rollingOf } from './utils/plan.ts';

export class KeepaliveDepsService extends Context.Service<KeepaliveDepsService, Deps>()(
  'agentlab/keepalive/KeepaliveDepsService',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const run = (yield* Runner).promise;
      const signIns = yield* SignInsService;
      const triage = yield* ChatsTriageService;
      return {
        now: () => Date.now(),
        enabled: () => isOn(ctx.paths.settings),
        save: (on) => {
          turn(ctx.paths.settings, on);
        },
        providers: async () => {
          const resolved = await run(ctx.t3.client().providers);
          return resolved
            .filter((r) => HEADLESS.includes(r.driver))
            .map((r) => ({
              instance: r.instance,
              driver: r.driver,
              model: r.tiers.quick.model,
              level: levelOf(r.tiers.quick, 'lowest'), // the lowest effort the quick tier's model offers
            }));
        },
        signedIn: async (driver) => {
          const { flow } = rollingOf(driver);
          return flow ? (await signIns.signIns.status(flow)).signedIn : true;
        },
        resetAt: async (driver) => {
          const { flow, label } = rollingOf(driver);
          const pool = await run(signIns.pool.state);
          return resetOf(pool.accounts, flow, label, Date.now()); // the pool's `resetsAt` is epoch ms (seconds only on the wire)
        },
        call: (p, prompt) => run(triage.call(p.driver, p.model, p.level, prompt)),
        warn: (message) => {
          ctx.log.warn(message);
        },
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
