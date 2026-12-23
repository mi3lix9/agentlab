// Following the kit chats: a short loop (one chat at most, a read of T3's database), no queue.
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { every } from '@/core/utils/loop.ts';
import { QaKitsService } from './service.ts';

const FOLLOW_MS = 15_000;

export class QaKitsJobs extends Context.Service<QaKitsJobs, { readonly following: Effect.Effect<never> }>()(
  'agentlab/qa-kits/QaKitsJobs',
  {
    make: Effect.gen(function* make() {
      const ctx = yield* AgentCtx;
      const kits = yield* QaKitsService;
      return {
        following: every(FOLLOW_MS, kits.follow, (error) => {
          ctx.log.warn('following the QA kit chats failed:', error);
        }),
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
