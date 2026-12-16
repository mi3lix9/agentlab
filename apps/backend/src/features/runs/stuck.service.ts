// A queued run nothing holds turns stuck with time alone (QUEUED_STUCK_MS), when no row changes. So each change of a
// run that leaves it queued gets a run-stuck job for the time it would turn stuck, and that job, if it still is,
// writes the change the hub follows.
import { ChangesFeed, record } from '@agentlab/platform/changes';
import { stuckAt, stuckQueued } from '@agentlab/core/docket-model';
import { Context, Effect, Layer, PubSub } from 'effect';
import { useLogger, withLogger } from 'evlog/effect';
import { Database } from '@/core/database.ts';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { QueueUnreachable } from './errors.ts';
import { RunsViewService } from './view.service.ts';

export class RunsStuckService extends Context.Service<
  RunsStuckService,
  {
    // the run's run-stuck job, when it is queued and would turn stuck later
    readonly schedule: (runId: string) => Effect.Effect<void, QueueUnreachable>;
    // at start: the runs queued before it, which no change will bring to `follow`
    readonly scheduleQueued: Effect.Effect<void, QueueUnreachable>;
    // the run-stuck job: the run turned stuck, so it changed
    readonly ran: (runId: string) => Effect.Effect<void>;
    // follows the feed's run changes for as long as the service runs; a job that could not be queued is logged as its
    // own wide event, and the next change of that run tries again
    readonly follow: Effect.Effect<never, never, ChangesFeed>;
  }
>()('agentlab/runs/RunsStuckService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const db = yield* Database;
    const jobs = yield* DocketJobs;
    const views = yield* RunsViewService;
    const schedule = (runId: string) =>
      Effect.suspend(() => {
        const at = stuckAt(views.run(runId));
        if (at === null || at <= now()) return Effect.void;
        return Effect.mapError(jobs.runStuck(runId, at), (e) => QueueUnreachable.of(e.cause));
      });
    const one = (runId: string) =>
      Effect.gen(function* scheduled() {
        const log = yield* useLogger();
        log.set({ run: { id: runId } });
        yield* schedule(runId).pipe(
          Effect.catchTag('QueueUnreachable', (e) =>
            Effect.sync(() => {
              log.error(e, { run: { why: e.why } });
            }),
          ),
        );
      }).pipe(withLogger('docket.run-stuck', { emit: 'onError' }));
    return {
      schedule,
      scheduleQueued: Effect.suspend(() =>
        Effect.forEach(views.inStage('queued'), (id) => schedule(id), { discard: true }),
      ),
      ran: (runId) =>
        Effect.sync(() => {
          if (stuckQueued(views.run(runId), now())) record(db.$client, 'run', runId);
        }),
      follow: Effect.scoped(
        Effect.gen(function* follow() {
          const feed = yield* ChangesFeed;
          const live = yield* feed.subscribe;
          return yield* Effect.forever(
            Effect.flatMap(PubSub.take(live), (e) => (e.topic === 'run' ? one(e.id) : Effect.void)),
          );
        }),
      ),
    } satisfies RunsStuckService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsViewService.layer));
}
