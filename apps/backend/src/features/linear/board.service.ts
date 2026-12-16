// A board as the Linear sync works with it: read afresh, its settings kept, the key's Linear user and the Linear
// people that are on the board.
import { Context, Effect, Layer } from 'effect';
import { BoardsService, type BoardRow, type LinearPerson } from '@/features/boards/index.ts';
import { PeopleService } from '@/features/people/index.ts';
import { LinearNotFound, LinearRefused, type LinearUnreachable } from './errors.ts';
import { LinearClient } from './linear.client.ts';
import { LinearKeysService } from './keys.service.ts';
import { authorOf as authorFrom, isKeyUser, keyOwner } from './utils/people.ts';
import type { Author, LinearApi } from './utils/types.ts';

export interface LinearBoardApi {
  // the board as it is now
  readonly fresh: (id: string) => Effect.Effect<BoardRow, LinearNotFound>;
  // the board's Linear settings written whole
  readonly save: (board: string, linear: BoardRow['linear']) => Effect.Effect<void, LinearNotFound>;
  // Linear with the board's key
  readonly apiFor: (board: BoardRow) => Effect.Effect<LinearApi, LinearRefused>;
  // the key's own Linear user, asked once and kept: their issues are the key owner's on the board
  readonly meOf: (api: LinearApi, board: BoardRow) => Effect.Effect<LinearPerson, LinearUnreachable | LinearNotFound>;
  // someone of Linear's as the board knows them: the key's user is its owner, a member by their email; anyone else
  // stays Linear's (undefined)
  readonly memberOf: (
    board: BoardRow,
    me: LinearPerson,
    id: string,
    email: string,
  ) => Effect.Effect<string | undefined>;
  readonly authorOf: (board: BoardRow, me: LinearPerson, name: string, email: string) => Effect.Effect<Author>;
}

export class LinearBoardService extends Context.Service<LinearBoardService, LinearBoardApi>()(
  'agentlab/linear/LinearBoardService',
) {
  static readonly make = Effect.gen(function* make() {
    const boards = yield* BoardsService;
    const keys = yield* LinearKeysService;
    const client = yield* LinearClient;
    const people = yield* PeopleService;
    const fresh = (id: string) =>
      Effect.flatMap(boards.byId(id), (board) =>
        board ? Effect.succeed(board) : Effect.fail(new LinearNotFound({ message: 'No such board.' })),
      );
    const memberOf = (board: BoardRow, me: LinearPerson, id: string, email: string) =>
      Effect.gen(function* memberOf() {
        if (isKeyUser(me, id, email)) return keyOwner(board);
        return email && (yield* boards.roleOn(board, email)) ? email : undefined;
      });
    return {
      fresh,
      save: (id, linear) => Effect.flatMap(fresh(id), (board) => boards.saveLinear(board, linear)),
      apiFor: (board) =>
        Effect.flatMap(keys.keyOf(board.id), (key) =>
          key
            ? Effect.succeed(client.api(key))
            : Effect.fail(new LinearRefused({ message: 'No Linear key: paste one in the board’s settings.' })),
        ),
      meOf: (api, board) =>
        Effect.gen(function* meOf() {
          if (board.linear.me) return board.linear.me;
          const me = yield* api.viewer();
          const now = yield* fresh(board.id);
          yield* boards.saveLinear(now, { ...now.linear, me });
          return me;
        }),
      memberOf,
      authorOf: (board, me, name, email) =>
        Effect.gen(function* linearAuthor() {
          const member = yield* memberOf(board, me, '', email);
          const someone = member ?? (email ? (yield* people.person(email))?.email : undefined);
          return authorFrom(someone, name, email);
        }),
    } satisfies LinearBoardService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
