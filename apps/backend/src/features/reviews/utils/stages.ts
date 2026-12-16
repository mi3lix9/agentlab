// Whether a run is over; the runs feature provides it, so reviews never reach into the runs.
import { Context, type Effect } from 'effect';

export class RunStages extends Context.Service<
  RunStages,
  { readonly over: (runId: string) => Effect.Effect<boolean> }
>()('agentlab/reviews/RunStages') {}
