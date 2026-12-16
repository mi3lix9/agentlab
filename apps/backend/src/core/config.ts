// The cluster's configuration (cluster.json, which agentctl renders) as a target reads it: re-read when the file changes,
// a broken version keeping the last good one.
import { ClusterFile, type ClusterJson } from '@agentlab/platform/cluster';
import { Context, Effect, Layer, Schedule } from 'effect';
import { Log } from './log.ts';

const RETRY_MS = 5000;

export interface ConfigApi {
  readonly path: string;
  // the cluster as it is now; throws only when no good version was ever read
  cluster(): ClusterJson;
  // completes once the file is readable: a service waits for it rather than crash-loops
  ready: Effect.Effect<void>;
}

export class Config extends Context.Service<Config, ConfigApi>()('agentlab/Config') {
  // `onError`: told why a version of the file could not be read
  static make(path: string, onError: (why: string) => void = () => undefined): ConfigApi {
    const file = new ClusterFile(path, onError);
    return {
      path,
      cluster: () => file.get(),
      ready: Effect.try({ try: () => file.get(), catch: (error) => error }).pipe(
        Effect.retry({ schedule: Schedule.spaced(RETRY_MS) }),
        Effect.asVoid,
        Effect.orDie,
      ),
    };
  }

  static layer(path: string): Layer.Layer<Config, never, Log> {
    return Layer.effect(
      Config,
      Effect.map(Effect.service(Log), (log) =>
        Config.make(path, (why) => {
          log.warn(why);
        }),
      ),
    );
  }
}
