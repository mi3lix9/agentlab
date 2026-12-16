// Who may see and do what, decided here for every call: a person by their role on the board (a private board is its
// person's alone), an agent by what its owner granted it (never above the owner's own role) and the issues assigned
// to it. Admins see how much is on a board they are not on, never what.
import { roleAtLeast, type Actor, type BoardRole } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import { BoardForbidden, BoardNotFound } from './errors.ts';
import { BoardsService } from './service.ts';
import { agentsOf } from '@agentlab/platform/cluster';
import { actorOf, ownerIn, whoKey } from './utils/access.ts';
import { cap } from './utils/levels.ts';
import type { BoardRow, Level, PersonWho, Who } from './utils/types.ts';

export class BoardsAccessService extends Context.Service<
  BoardsAccessService,
  {
    readonly actorOf: (who: Who) => Actor;
    readonly whoKey: (who: Who) => string;
    // an agent's owner (undefined: no such agent), and a person's agents
    readonly ownerOf: (agent: string) => Effect.Effect<string | undefined>;
    readonly agentsOf: (email: string) => Effect.Effect<string[]>;
    // What `who` may do with one issue (undefined: they may not know it exists).
    readonly issueLevel: (who: Who, issue: IssueRow, board: BoardRow) => Effect.Effect<Level | undefined>;
    // A board for a person who needs at least `needed` on it; others are told it does not exist.
    readonly boardFor: (
      who: PersonWho,
      ref: string,
      needed: BoardRole,
    ) => Effect.Effect<BoardRow, BoardNotFound | BoardForbidden>;
    // A board, archived or not, for one of its owners: archiving, restoring and deleting it are theirs alone.
    readonly ownedBoard: (who: PersonWho, ref: string) => Effect.Effect<BoardRow, BoardNotFound | BoardForbidden>;
    // the board an issue is on
    readonly boardOf: (issue: IssueRow) => Effect.Effect<BoardRow, BoardNotFound>;
    readonly canRead: (who: Who, issue: IssueRow) => Effect.Effect<boolean, BoardNotFound>;
    // The issue's board, unless `who` lacks `needed` on the issue: unknown is not found (it may not be theirs to
    // know), too little is forbidden.
    readonly need: (
      who: Who,
      issue: IssueRow,
      needed: Level,
    ) => Effect.Effect<BoardRow, BoardNotFound | BoardForbidden>;
  }
>()('agentlab/boards/BoardsAccessService') {
  static readonly make = Effect.gen(function* make() {
    const { cluster } = yield* DocketBase;
    const boards = yield* BoardsService;
    const boardOf = (issue: IssueRow) =>
      Effect.flatMap(boards.byId(issue.board), (board) =>
        board ? Effect.succeed(board) : Effect.fail(new BoardNotFound({ message: 'No such issue.' })),
      );
    const issueLevel = (who: Who, issue: IssueRow, board: BoardRow) =>
      Effect.gen(function* issueLevel() {
        if (board.archived) return undefined;
        if (who.kind === 'person') return cap(yield* boards.roleOn(board, who.email));
        const onBoard = yield* boards.agentLevel(board, who.agent);
        if (onBoard === 'work' || !(issue.assignee?.kind === 'agent' && issue.assignee.agent === who.agent)) {
          return onBoard;
        }
        // an issue assigned to it: it works it as far as its owner's role there goes, and loses it when the owner leaves
        return cap(yield* boards.roleOn(board, ownerIn(cluster(), who.agent) ?? '')) ?? onBoard;
      });
    return {
      actorOf,
      whoKey,
      ownerOf: (agent) => Effect.sync(() => ownerIn(cluster(), agent)),
      agentsOf: (email) => Effect.sync(() => agentsOf(cluster(), email)),
      issueLevel,
      boardFor: (who, ref, needed) =>
        Effect.gen(function* boardFor() {
          const board = yield* boards.find(ref);
          const role = board && !board.archived ? yield* boards.roleOn(board, who.email) : undefined;
          if (!board || !role) return yield* new BoardNotFound({ message: 'No such board.' });
          if (!roleAtLeast(role, needed)) {
            return yield* new BoardForbidden({
              message:
                needed === 'owner' ? 'Only the board’s owners change that.' : 'You can read this board, not change it.',
            });
          }
          return board;
        }),
      ownedBoard: (who, ref) =>
        Effect.gen(function* ownedBoard() {
          const board = yield* boards.find(ref);
          const role = board ? yield* boards.roleOn(board, who.email) : undefined;
          if (!board || !role) return yield* new BoardNotFound({ message: 'No such board.' });
          if (role !== 'owner') return yield* new BoardForbidden({ message: 'Only the board’s owners change that.' });
          return board;
        }),
      boardOf,
      canRead: (who, issue) =>
        Effect.flatMap(boardOf(issue), (board) =>
          Effect.map(issueLevel(who, issue, board), (level) => level !== undefined),
        ),
      need: (who, issue, needed) =>
        Effect.gen(function* need() {
          const board = yield* boardOf(issue);
          const level = yield* issueLevel(who, issue, board);
          if (!level) return yield* new BoardNotFound({ message: 'No such issue.' });
          if (needed === 'work' && level !== 'work') {
            return yield* new BoardForbidden({
              message:
                who.kind === 'person'
                  ? 'You can read and comment on this board, not change it.'
                  : 'Your owner gave you this board to read: you can comment, not change it.',
            });
          }
          return board;
        }),
    } satisfies BoardsAccessService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(BoardsService.layer));
}
