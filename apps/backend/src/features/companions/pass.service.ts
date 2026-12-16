// The companion's sensing: a pass over every followed task, the periodic work that isn't the pass, and the write of what
// the hub shows (utils/pass.ts).
import { Context, Effect, Layer } from 'effect';
import { checkSetup, poll, pollOnce, schedule, write, type Pass } from './utils/pass.ts';

export class CompanionsPassService extends Context.Service<
  CompanionsPassService,
  {
    // one pass, timed per step
    readonly once: Effect.Effect<Pass>;
    // passes for as long as the companion runs
    readonly loop: Effect.Effect<never>;
    // the periodic schedulers, on the poll queue
    readonly schedule: Effect.Effect<void>;
    // what a chat app's setup lacks, said on the hub
    readonly checkSetup: Effect.Effect<void>;
    // save the tasks and publish what changed since the last write
    readonly write: Effect.Effect<void>;
  }
>()('agentlab/companions/CompanionsPassService', {
  make: Effect.sync(() => ({
    once: Effect.promise(pollOnce),
    loop: Effect.promise(poll),
    schedule: Effect.promise(schedule),
    checkSetup: Effect.promise(checkSetup),
    write: Effect.promise(write),
  })),
}) {
  static readonly layer: Layer.Layer<CompanionsPassService> = Layer.effect(this, this.make);
}
