// A port: what boards need of the mentions above them (the runs people asked of companions on a deleted board's issues,
// which no foreign key removes). The mentions feature provides it.
import { Context, Layer, type Effect } from 'effect';

interface Api {
  // made inside the deleting transaction
  readonly dropOfBoard: (board: string) => Effect.Effect<void>;
}

export class BoardsMentionsService extends Context.Service<BoardsMentionsService, Api>()(
  'agentlab/boards/BoardsMentionsService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<BoardsMentionsService> => Layer.succeed(this, this.make(api));
}
