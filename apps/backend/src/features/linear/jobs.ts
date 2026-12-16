// Linear sync's jobs (queue 'docket', defined in core/utils/docket-jobs.ts): `LinearJobs` is what each one does when it
// runs: the pull, a push, the import of a team and the re-sync of a board's issues.
import { Context, Effect, Layer } from 'effect';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { LinearService } from './service.ts';
import type { LinearFailure } from './utils/failures.ts';
import type { Progress } from './utils/types.ts';

export interface LinearJobsApi {
  readonly sync: (board: string) => Effect.Effect<void, LinearFailure>;
  readonly push: (board: string, issue: string) => Effect.Effect<void, LinearFailure>;
  // `last`: no try is left after this one
  readonly import: (board: string, last: boolean, progress: Progress) => Effect.Effect<void, LinearFailure>;
  readonly repair: (board: string, progress: Progress) => Effect.Effect<void, LinearFailure>;
  readonly resync: (board: string) => Effect.Effect<void>;
  // after a start: every board with sync on is scheduled again, and each board not repaired yet is
  readonly start: Effect.Effect<void>;
}

export class LinearJobs extends Context.Service<LinearJobs, LinearJobsApi>()('agentlab/linear/LinearJobs') {
  static readonly make = Effect.gen(function* make() {
    const jobs = yield* DocketJobs;
    const linear = yield* LinearService;
    return {
      sync: (board) => Effect.asVoid(linear.pull(board)),
      push: linear.push,
      import: (board, last, progress) => Effect.asVoid(linear.runImport(board, last, progress)),
      repair: (board, progress) => Effect.asVoid(linear.repair(board, progress)),
      resync: (board) =>
        Effect.gen(function* resync() {
          // its sync may have been turned off meanwhile
          if ((yield* linear.syncedBoards()).includes(board)) yield* Effect.orDie(jobs.linearRepair(board));
        }),
      start: Effect.gen(function* start() {
        for (const board of yield* linear.syncedBoards()) yield* Effect.orDie(jobs.linearSchedule(board, true));
        for (const board of yield* linear.unrepairedBoards()) yield* Effect.orDie(jobs.linearRepair(board));
      }),
    } satisfies LinearJobs['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(LinearService.layer));
}
