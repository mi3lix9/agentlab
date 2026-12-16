// Pulling from Linear: every change of a board's team taken as Linear has it, the import of a whole team, and the
// re-sync of every linked issue.
import { Context, Effect, Exit, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs } from '@/core/docket-jobs.ts';
import { BoardsService, type LinearRepair } from '@/features/boards/index.ts';
import { IssuesService } from '@/features/issues/index.ts';
import { LinearBoardService } from './board.service.ts';
import { LinearTakeService } from './take.service.ts';
import { troubleOf, type LinearFailure } from './utils/failures.ts';
import { BATCH, byUpdate, factsOf, REPAIR_VERSION, since } from './utils/pull.ts';
import { noteOf } from './utils/push.ts';
import type { Progress } from './utils/types.ts';

const NO_PROGRESS: Progress = () => Effect.void;

export interface LinearSyncApi {
  // the boards whose sync is on, and those whose issues this version's sync never all re-read
  readonly syncedBoards: () => Effect.Effect<string[]>;
  readonly unrepairedBoards: () => Effect.Effect<string[]>;
  // One pull: every issue of the team (and label) Linear changed since the last one; the first takes the last 90 days,
  // or the whole team when `all` (an import), saying how far it got to `progress`. How many it took.
  readonly pull: (board: string, opts?: { all?: boolean; progress?: Progress }) => Effect.Effect<number, LinearFailure>;
  // A re-sync of every issue linked to Linear: each read again and taken as a pull takes it (status, assignee, links,
  // relations, parent, comments, history), so taking it twice changes nothing and no issue is made twice. `progress`
  // hears how far it got; the board shows it too ("Re-syncing 340 of 1,214").
  readonly repair: (
    board: string,
    progress?: Progress,
  ) => Effect.Effect<{ total: number; changed: number }, LinearFailure>;
  // The import's pull; after it (or its last try) the sync's schedule carries on from where it ended.
  readonly runImport: (board: string, last: boolean, progress: Progress) => Effect.Effect<number, LinearFailure>;
}

export class LinearSyncService extends Context.Service<LinearSyncService, LinearSyncApi>()(
  'agentlab/linear/LinearSyncService',
) {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const jobs = yield* DocketJobs;
    const boards = yield* BoardsService;
    const issues = yield* IssuesService;
    const linear = yield* LinearBoardService;
    const taking = yield* LinearTakeService;

    const setRepair = (board: string, repair: LinearRepair) =>
      Effect.gen(function* setRepair() {
        const current = yield* linear.fresh(board);
        yield* linear.save(board, { ...current.linear, repair });
      });

    const pull: LinearSyncApi['pull'] = (boardId, opts = {}) =>
      Effect.gen(function* pull() {
        const { all = false, progress = NO_PROGRESS } = opts;
        const board = yield* linear.fresh(boardId);
        if (!board.linear.on || !board.linear.team) return 0;
        const api = yield* linear.apiFor(board);
        const changed = yield* api
          .issuesSince(board.linear.team, board.linear.label, since(board.linear, now(), all))
          .pipe(
            Effect.tapError((error) => linear.save(board.id, { ...board.linear, state: 'error', note: noteOf(error) })),
          );
        let cursor = board.linear.cursor;
        let done = 0;
        let taken = 0;
        yield* progress(0, changed.length);
        const me = yield* linear.meOf(api, board);
        const sorted = byUpdate(changed);
        for (const remote of sorted) {
          if (yield* taking.take(board, remote, me, !all)) taken++;
          cursor = Math.max(cursor, Date.parse(remote.updatedAt));
          yield* progress(++done, changed.length);
        }
        for (const remote of sorted) yield* taking.takeRelations(board, remote); // once every issue of the pull is here
        const after = yield* linear.fresh(board.id);
        yield* linear.save(board.id, { ...after.linear, cursor, at: now(), state: 'ok', note: '' });
        return taken;
      });

    const repair: LinearSyncApi['repair'] = (boardId, progress = NO_PROGRESS) =>
      Effect.gen(function* repair() {
        const board = yield* linear.fresh(boardId);
        if (!board.linear.on || !board.linear.team) return { total: 0, changed: 0 };
        const api = yield* linear.apiFor(board);
        const ids = yield* issues.linkedIds(board.id);
        // a synced board has every issue in Linear: the ones it lacks (made before this was so, or never pushed) go now
        for (const id of yield* issues.unlinked(board.id)) {
          yield* issues.markPending(id);
          yield* Effect.orDie(jobs.linearPush(board.id, id));
        }
        const total = ids.length;
        const state = { state: 'running' as const, done: 0, total, changed: 0, at: now(), note: '' };
        yield* setRepair(board.id, state);
        yield* progress(0, total);
        const facts = (id: string) =>
          Effect.gen(function* facts() {
            const i = yield* issues.ofLinear(board.id, id);
            const rels = yield* issues.relationsAround(i?.id ?? '');
            const links = yield* issues.linkEntries(i?.id ?? '');
            return factsOf(
              i?.status,
              i?.assignee,
              i?.linearAssignee,
              i?.parent,
              i?.linearParent,
              i?.project,
              i?.cycle,
              rels,
              links,
            );
          });
        const reread = Effect.gen(function* reread() {
          const me = yield* linear.meOf(api, board);
          for (let n = 0; n < ids.length; n += BATCH) {
            const batch = ids.slice(n, n + BATCH);
            const remotes = yield* api.issuesByIds(batch);
            const before = new Map<string, string>();
            for (const id of batch) before.set(id, yield* facts(id));
            for (const remote of remotes) yield* taking.take(yield* linear.fresh(board.id), remote, me);
            for (const remote of remotes) yield* taking.takeRelations(yield* linear.fresh(board.id), remote);
            for (const id of batch) if (before.get(id) !== (yield* facts(id))) state.changed++;
            state.done = Math.min(total, n + batch.length);
            yield* setRepair(board.id, state);
            yield* progress(state.done, total);
          }
        });
        yield* Effect.tapError(reread, (error) =>
          setRepair(board.id, { ...state, state: 'error', note: troubleOf(error) }),
        );
        yield* setRepair(board.id, { ...state, state: 'done', at: now() });
        const after = yield* linear.fresh(board.id);
        yield* linear.save(after.id, { ...after.linear, repaired: REPAIR_VERSION });
        return { total, changed: state.changed };
      });

    return {
      syncedBoards: boards.syncedBoards,
      unrepairedBoards: () => boards.unrepairedBoards(REPAIR_VERSION),
      pull,
      repair,
      runImport: (boardId, last, progress) =>
        Effect.onExit(
          Effect.gen(function* runImport() {
            const taken = yield* pull(boardId, { all: true, progress });
            const board = yield* linear.fresh(boardId);
            yield* linear.save(boardId, { ...board.linear, repaired: REPAIR_VERSION }); // all just read
            return taken;
          }),
          (exit) =>
            Effect.gen(function* schedule() {
              const board = yield* linear.fresh(boardId);
              if ((Exit.isSuccess(exit) || last) && board.linear.on) {
                yield* Effect.orDie(jobs.linearSchedule(boardId, true));
              }
            }),
        ),
    } satisfies LinearSyncService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(LinearBoardService.layer, LinearTakeService.layer)),
  );
}
