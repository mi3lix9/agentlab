// When the agent is paused (a usage limit holds it), as the runs, mentions and watches ask it. The waits feature, which
// knows the limits, provides it.
import { Context, Layer, type Effect } from 'effect';

export interface PauseApi {
  // the epoch ms the agent is paused until; undefined: it is not
  readonly until: Effect.Effect<number | undefined>;
  // the same for the callers that still run on promises
  readonly promise: () => Promise<number | undefined>;
}

export class Pause extends Context.Service<Pause, PauseApi>()('agentlab/Pause') {
  static layer(pause: PauseApi): Layer.Layer<Pause> {
    return Layer.succeed(Pause, pause);
  }
}
