// A port: what boards need of the people (whom a board may be shared with), which read the boards' Linear tables. The
// entry provides it from the people service.
import type { Effect } from 'effect';
import { Context, Layer } from 'effect';

interface Api {
  readonly inCluster: (email: string) => Effect.Effect<boolean>;
  readonly person: (email: string) => Effect.Effect<{ readonly name: string } | undefined>;
}

export class BoardsPeopleService extends Context.Service<BoardsPeopleService, Api>()(
  'agentlab/boards/BoardsPeopleService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<BoardsPeopleService> => Layer.succeed(this, this.make(api));
}
