// The boards as the rest of the service reads them: a board by its id or key, who is on it and what each person or
// agent may do there, and what a board holds as a whole (statuses, labels, projects, views). Who may do what with a
// board's issues is access.service.ts; its changes are edit.service.ts.
import type { BoardRole, StatusRole } from '@agentlab/core/docket-model';
import { compareStatuses } from '@agentlab/core/docket-rules';
import { Context, Effect, Layer } from 'effect';
import { newId } from '@/core/utils/ids.ts';
import { DocketBase } from '@/core/docket-base.ts';
import { BoardNotFound, StatusMissing } from './errors.ts';
import { BoardsRepository, type GrantRow, type InviteRow, type ProjectRow, type ViewRow } from './repository.ts';
import { ownerIn } from './utils/access.ts';
import { cap, lower } from './utils/levels.ts';
import type { BoardRow, Level, StatusOf, StatusRow } from './utils/types.ts';

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

export class BoardsService extends Context.Service<
  BoardsService,
  {
    // by id, or by key (any case)
    readonly find: (ref: string) => Effect.Effect<BoardRow | undefined>;
    readonly byId: (id: string) => Effect.Effect<BoardRow | undefined>;
    // by its id; no such board is a refusal
    readonly get: (id: string) => Effect.Effect<BoardRow, BoardNotFound>;
    // every board, or only the archived (or not archived) ones
    readonly all: (archived?: boolean) => Effect.Effect<BoardRow[]>;
    // a private board is its person's alone; a team board's member has the role they were given
    readonly roleOn: (board: BoardRow, email: string) => Effect.Effect<BoardRole | undefined>;
    // what an agent may do on a whole board: its grant, capped by its owner's role there now
    readonly agentLevel: (board: BoardRow, agent: string) => Effect.Effect<Level | undefined>;
    // the boards a person is on, newest first
    readonly boardsOf: (email: string) => Effect.Effect<{ board: BoardRow; role: BoardRole }[]>;
    // the boards an agent sees whole (granted), with what it may do there
    readonly agentBoards: (agent: string) => Effect.Effect<{ board: BoardRow; level: Level }[]>;
    readonly owners: (board: BoardRow) => Effect.Effect<string[]>;
    readonly members: (board: string) => Effect.Effect<{ email: string; role: BoardRole }[]>;
    readonly invites: (board: string) => Effect.Effect<InviteRow[]>;
    readonly grants: (board: string) => Effect.Effect<GrantRow[]>;
    readonly statuses: (board: string) => Effect.Effect<StatusRow[]>;
    readonly status: (board: string, id: string) => Effect.Effect<StatusRow | undefined>;
    // a status by its id or its name (case aside)
    readonly statusByRef: (board: string, ref: string) => Effect.Effect<StatusRow | undefined>;
    readonly roleStatus: (board: string, role: StatusRole) => Effect.Effect<StatusRow, StatusMissing>;
    // status() over these boards' statuses, read at once
    readonly statusLookup: (boards: string[]) => Effect.Effect<StatusOf>;
    readonly labels: (board: string) => Effect.Effect<{ name: string; color: string }[]>;
    // the board's labels of these names (any case), each made when the board lacks it
    readonly labelIds: (board: string, names: string[]) => Effect.Effect<string[]>;
    // a label the board lacks, of this color
    readonly addLabel: (board: string, name: string, color: string) => Effect.Effect<void>;
    // the number the board's next issue takes, and its key (undefined: no such board); the issues write it back
    readonly nextNumber: (board: string) => Effect.Effect<{ n: number; key: string } | undefined>;
    readonly setNextNumber: (board: string, n: number) => Effect.Effect<void>;
    readonly projects: (board: string) => Effect.Effect<ProjectRow[]>;
    // the board's saved views a person sees: the shared ones and their own
    readonly views: (board: string, email: string) => Effect.Effect<ViewRow[]>;
    // a board's Linear settings written whole (the Linear sync keeps them)
    readonly saveLinear: (board: BoardRow, linear: BoardRow['linear']) => Effect.Effect<void>;
    // the boards whose Linear sync is on, and those whose issues a re-sync of `version` never all re-read
    readonly syncedBoards: () => Effect.Effect<string[]>;
    readonly unrepairedBoards: (version: number) => Effect.Effect<string[]>;
    // the board's project that now follows Linear's project of that id
    readonly linkProject: (id: string, linear: string) => Effect.Effect<void>;
    // a project Linear's issue brought, and its id
    readonly addProject: (board: string, name: string, linear: string) => Effect.Effect<string>;
  }
>()('agentlab/boards/BoardsService') {
  static readonly make = Effect.gen(function* make() {
    const { cluster } = yield* DocketBase;
    const repo = yield* BoardsRepository;
    const roleOn = (board: BoardRow, email: string) =>
      board.kind === 'private'
        ? Effect.succeed(board.owner === email ? ('owner' as const) : undefined)
        : repo.roleOf(board.id, email);
    const agentLevel = (board: BoardRow, agent: string) =>
      Effect.gen(function* agentLevel() {
        const owner = ownerIn(cluster(), agent);
        if (!owner || board.archived) return undefined;
        const granted = yield* repo.grantLevel(board.id, agent);
        return lower(granted, cap(yield* roleOn(board, owner)));
      });
    const statuses = (board: string) => Effect.map(repo.statuses(board), (rows) => rows.toSorted(compareStatuses));
    return {
      find: (ref) => {
        const key = ref.trim();
        return Effect.flatMap(repo.byId(key), (found) =>
          found ? Effect.succeed(found) : repo.byKey(key.toUpperCase()),
        );
      },
      byId: repo.byId,
      get: (id) =>
        Effect.flatMap(repo.byId(id), (row) =>
          row ? Effect.succeed(row) : Effect.fail(new BoardNotFound({ message: 'No such board.' })),
        ),
      all: repo.all,
      roleOn,
      agentLevel,
      boardsOf: (email) =>
        Effect.gen(function* boardsOf() {
          const found: { board: BoardRow; role: BoardRole }[] = [];
          for (const board of yield* repo.all(false)) {
            const role = yield* roleOn(board, email);
            if (role) found.push({ board, role });
          }
          return found.sort((a, b) => b.board.created - a.board.created);
        }),
      agentBoards: (agent) =>
        Effect.gen(function* agentBoards() {
          const found: { board: BoardRow; level: Level }[] = [];
          for (const g of yield* repo.grantsOfAgent(agent)) {
            const board = yield* repo.byId(g.board);
            const level = board ? yield* agentLevel(board, agent) : undefined;
            if (board && level) found.push({ board, level });
          }
          return found;
        }),
      owners: (board) => (board.kind === 'private' ? Effect.succeed([board.owner]) : repo.ownersOf(board.id)),
      members: repo.membersOf,
      invites: repo.invitesOf,
      grants: repo.grantsOfBoard,
      statuses,
      status: (board, id) => Effect.map(repo.statuses(board), (rows) => rows.find((s) => s.id === id)),
      statusByRef: (board, ref) => {
        const want = ref.trim().toLowerCase();
        return Effect.map(statuses(board), (rows) =>
          rows.find((s) => s.id.toLowerCase() === want || s.name.toLowerCase() === want),
        );
      },
      roleStatus: (board, role) =>
        Effect.flatMap(statuses(board), (rows) => {
          const found = rows.find((s) => s.role === role);
          return found
            ? Effect.succeed(found)
            : Effect.fail(new StatusMissing({ message: `board ${board} has no ${role} status` }));
        }),
      statusLookup: (ids) =>
        Effect.map(repo.statusesOf(ids), (rows) => {
          const byId = new Map(rows.map((s) => [s.id, s]));
          return (board, id) => {
            const s = byId.get(id);
            return s?.board === board ? s : undefined;
          };
        }),
      labels: (board) =>
        Effect.map(repo.labels(board), (rows) =>
          rows.toSorted((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())),
        ),
      labelIds: repo.labelIds,
      addLabel: repo.addLabel,
      nextNumber: repo.nextNumber,
      setNextNumber: repo.setNextNumber,
      projects: (board) => Effect.map(repo.projects(board), (rows) => rows.toSorted(byName)),
      views: (board, email) =>
        Effect.map(repo.views(board), (rows) => rows.filter((v) => v.shared || v.person === email).toSorted(byName)),
      saveLinear: (board, linear) => repo.saveLinear(board.id, linear),
      syncedBoards: repo.syncedBoards,
      unrepairedBoards: repo.unrepairedBoards,
      linkProject: repo.linkProject,
      addProject: (board, name, linear) => {
        const id = newId();
        return Effect.as(repo.addProject({ id, board, name: name.slice(0, 80), linear }), id);
      },
    } satisfies BoardsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(BoardsRepository.layer));
}
