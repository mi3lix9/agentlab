// A port: what boards need of the features that keep things of a board outside its own tables (its files, its Linear
// key), told when it is deleted. Those features provide it.
import { Context, Layer, type Effect } from 'effect';

interface Api {
  // what the board keeps outside docket.db, once it is gone
  readonly forget: (board: string) => Effect.Effect<void>;
}

export class BoardsGoneService extends Context.Service<BoardsGoneService, Api>()('agentlab/boards/BoardsGoneService') {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<BoardsGoneService> => Layer.succeed(this, this.make(api));
}
