// The outbox's job: one recorded item of an agent's send.json acted on (utils/outbox.ts runs it), on the outbox queue so
// a chat app that is down is retried, never skipped. `OutboxJobs` is the job as the companion's code reaches it.
import { Context, Effect, Layer } from 'effect';
import { serve } from '@/core/companion-runtime.ts';
import { deliverId, deliverJob, OUTBOX_QUEUE } from './utils/deliver.ts';

export class OutboxJobs extends Context.Service<
  OutboxJobs,
  {
    readonly queue: string;
    readonly job: typeof deliverJob;
    // the deliver job of a ledger item: queueing it again is a no-op
    readonly idOf: (taskKey: string, item: string) => string;
  }
>()('agentlab/outbox/OutboxJobs', {
  make: Effect.succeed({ queue: OUTBOX_QUEUE, job: deliverJob, idOf: deliverId }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

serve(() => OutboxJobs.layer);
