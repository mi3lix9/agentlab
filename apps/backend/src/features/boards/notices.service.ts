// A port: what boards need of the notices above them (someone is invited to a board, or asks to be). The inbox
// provides it.
import { Context, Layer, type Effect } from 'effect';
import type { BoardRow } from './utils/types.ts';

interface Api {
  // an invitation notice for `person`, from `by` (an email)
  readonly invited: (person: string, board: BoardRow, by: string) => Effect.Effect<void>;
}

export class BoardsNoticesService extends Context.Service<BoardsNoticesService, Api>()(
  'agentlab/boards/BoardsNoticesService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<BoardsNoticesService> => Layer.succeed(this, this.make(api));
}
