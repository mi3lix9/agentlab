// A port: what boards need of the issues above them (a board's new key keeps the old identifiers, its removed statuses
// move their issues, a member who left drops their agents' issues, a deleted board takes its relations). The issues
// feature provides it.
import { Context, Layer, type Effect } from 'effect';
import type { BoardRow, PersonWho, StatusRow } from './utils/types.ts';

interface Api {
  readonly keepKeys: (board: string, oldKey: string) => Effect.Effect<void>;
  readonly moveOrphaned: (
    board: string,
    kept: Pick<StatusRow, 'id' | 'name' | 'type' | 'role'>[],
    old: Map<string, StatusRow>,
    by: string,
  ) => Effect.Effect<void>;
  readonly dropAgentsOf: (who: PersonWho, board: BoardRow, email: string) => Effect.Effect<void>;
  readonly ofBoard: (board: string) => Effect.Effect<string[]>;
  readonly dropRelations: (board: string) => Effect.Effect<void>;
}

export class BoardsIssuesService extends Context.Service<BoardsIssuesService, Api>()(
  'agentlab/boards/BoardsIssuesService',
) {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<BoardsIssuesService> => Layer.succeed(this, this.make(api));
}
