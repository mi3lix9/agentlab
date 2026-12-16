// The runs' jobs (queue 'docket', defined in core/utils/docket-jobs.ts): `RunsJobs` is what each one does when it runs:
// the call to an agent taken or missed, a merge after its Undo window, and a queued run that may have turned stuck.
import { Context, Effect, Layer } from 'effect';
import type { DispatchData } from '@/core/utils/docket-jobs.ts';
import { RunsAskService } from './ask.service.ts';
import { RunsRequestsService } from './requests.service.ts';
import { RunsStuckService } from './stuck.service.ts';

export interface RunsJobsApi {
  // the agent has the call
  readonly sent: (d: DispatchData) => Effect.Effect<void>;
  // a try did not get through, and the call is tried again
  readonly missed: (d: DispatchData, why: string) => Effect.Effect<void>;
  readonly mergeOk: (runId: string, by: string) => Effect.Effect<void>;
  readonly runStuck: (runId: string) => Effect.Effect<void>;
}

export class RunsJobs extends Context.Service<RunsJobs, RunsJobsApi>()('agentlab/runs/RunsJobs') {
  static readonly make = Effect.gen(function* make() {
    const ask = yield* RunsAskService;
    const requests = yield* RunsRequestsService;
    const stuck = yield* RunsStuckService;
    return {
      sent: requests.sent,
      missed: requests.missed,
      mergeOk: ask.mergeOkRan,
      runStuck: stuck.ran,
    } satisfies RunsJobs['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(RunsAskService.layer, RunsRequestsService.layer, RunsStuckService.layer)),
  );
}
