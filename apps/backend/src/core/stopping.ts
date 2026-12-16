// Docket's loops (pipeline steps, mention runs) end once the service stops: they let go of their job, which goes back
// in line under a worker to follow its chat after the restart, and read nothing more.
import { type CancelledError, idle, ReleasedError } from '@agentlab/platform/queue';
import { Context, Effect, Layer } from 'effect';

export interface StoppingApi {
  // lets go of the job (a ReleasedError) once the service has stopped
  going(stopped: AbortSignal): Effect.Effect<void, ReleasedError>;
  // waits ms, cut short when the service stops; a job a person cancels ends with a CancelledError
  pause(stopped: AbortSignal, ms: number): Effect.Effect<void, ReleasedError | CancelledError>;
}

export const going = (stopped: AbortSignal): void => {
  if (stopped.aborted) throw new ReleasedError();
};

export const pause = async (stopped: AbortSignal, ms: number): Promise<void> => {
  await idle(ms, stopped);
  going(stopped);
};

export class Stopping extends Context.Service<Stopping, StoppingApi>()('agentlab/Stopping') {
  static make(): StoppingApi {
    return {
      going: (stopped) => (stopped.aborted ? Effect.fail(new ReleasedError()) : Effect.void),
      pause: (stopped, ms) =>
        Effect.tryPromise({
          try: () => pause(stopped, ms),
          catch: (error) => error as ReleasedError | CancelledError, // all `idle` and `going` throw
        }),
    };
  }

  static layer: Layer.Layer<Stopping> = Layer.sync(Stopping, () => Stopping.make());
}

export interface ShutdownApi {
  readonly signal: AbortSignal; // aborted when the service stops
  readonly stop: () => void;
}

// The service stopping, as the signal the loops above are given: pipeline steps, mention runs and watch steps waiting on
// their chats let go.
export class Shutdown extends Context.Service<Shutdown, ShutdownApi>()('agentlab/Shutdown') {
  static make(): ShutdownApi {
    const stopping = new AbortController();
    return {
      signal: stopping.signal,
      stop: () => {
        stopping.abort();
      },
    };
  }

  static layer: Layer.Layer<Shutdown> = Layer.sync(Shutdown, () => Shutdown.make());
}
