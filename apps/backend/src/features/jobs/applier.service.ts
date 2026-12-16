// The host's side: the schedules, the queues' job schedulers kept in line with the cluster (backups, updates, the
// cleanup and the dependency upgrade), listed for the hub, run now on request.
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import { HostContext, type JobRef } from '@/core/host-context.ts';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { CHORES } from './utils/defs.ts';
import type { Queues } from './utils/enqueue.ts';
import { listSchedules, previewCleanup, runNow, syncSchedules, type ScheduleName } from './utils/schedules.ts';

export class JobsApplierService extends Context.Service<
  JobsApplierService,
  {
    readonly sync: Effect.Effect<void, CheckFailed>;
    readonly schedules: Effect.Effect<{ name: ScheduleName; pattern: string; next: number | null }[], CheckFailed>;
    // when the chores queue's schedule `name` next runs (null: not scheduled)
    readonly nextChore: (name: string) => Effect.Effect<number | null, CheckFailed>;
    readonly runNow: (name: ScheduleName) => Effect.Effect<JobRef, CheckFailed>;
    readonly previewCleanup: Effect.Effect<JobRef, CheckFailed>;
  }
>()('agentlab/jobs/JobsApplierService') {
  static make(queues: Queues) {
    return Effect.gen(function* make() {
      const host = yield* HostContext;
      return {
        sync: Effect.tryPromise({
          try: () => syncSchedules(queues, host.cluster()),
          catch: failing('schedules'),
        }).pipe(wide('host.jobs.sync')),
        schedules: Effect.tryPromise({
          try: () => listSchedules(queues, host.cluster()),
          catch: failing('schedules'),
        }),
        nextChore: (name: string) =>
          Effect.tryPromise({
            try: async () => (await queues[CHORES].getJobScheduler(name))?.next ?? null,
            catch: failing('schedules'),
          }),
        runNow: (name: ScheduleName) =>
          Effect.tryPromise({ try: () => runNow(queues, host.cluster(), name), catch: failing('run now') }).pipe(
            wide('host.jobs.run-now', { job: { schedule: name } }),
          ),
        previewCleanup: Effect.tryPromise({
          try: () => previewCleanup(queues),
          catch: failing('cleanup preview'),
        }).pipe(wide('host.jobs.preview-cleanup')),
      };
    });
  }

  static layer(queues: Queues): Layer.Layer<JobsApplierService, never, HostContext> {
    return Layer.effect(this, this.make(queues));
  }
}
