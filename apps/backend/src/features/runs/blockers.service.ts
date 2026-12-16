// Whether an issue is closed, and which open issues block it.
import { isClosedType } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { BoardsService, type StatusOf } from '@/features/boards/index.ts';
import { identifier, type IssueRow } from '@/features/issues/index.ts';
import { RunsViewService } from './view.service.ts';

const LINEAR_CLOSED = new Set(['completed', 'canceled', 'duplicate']);

export class RunsBlockersService extends Context.Service<
  RunsBlockersService,
  {
    // done, canceled or a duplicate: agents never start it
    readonly closed: (issue: Pick<IssueRow, 'board' | 'status'>, statusOf?: StatusOf) => Effect.Effect<boolean>;
    // the open issues that block this one, by identifier: on the board (not archived or closed), or only in Linear (by
    // its state there)
    readonly waitingOn: (issueId: string) => Effect.Effect<string[]>;
    // waitingOn for many issues at once, by issue id
    readonly waitingOnAll: (issueIds: string[]) => Effect.Effect<Map<string, string[]>>;
  }
>()('agentlab/runs/RunsBlockersService') {
  static readonly make = Effect.gen(function* make() {
    const views = yield* RunsViewService;
    const boards = yield* BoardsService;
    const closed = (issue: Pick<IssueRow, 'board' | 'status'>, statusOf?: StatusOf) =>
      statusOf
        ? Effect.succeed(isClosedType(statusOf(issue.board, issue.status)?.type))
        : Effect.map(boards.status(issue.board, issue.status), (status) => isClosedType(status?.type));
    const waitingOnAll = (issueIds: string[]) =>
      Effect.gen(function* waitingOnAll() {
        const out = new Map<string, string[]>();
        const rows = views.blockedBy(issueIds);
        const others = new Map(views.blockerFacts(rows.map((r) => r.issue).filter(Boolean)).map((i) => [i.id, i]));
        const boardIds = [...new Set([...others.values()].map((i) => i.board))];
        const boardRows = new Map(views.boardKeys(boardIds).map((b) => [b.id, b]));
        const statusOf = yield* boards.statusLookup(boardIds);
        for (const r of rows) {
          const list = out.get(r.to) ?? [];
          out.set(r.to, list);
          if (!r.issue) {
            if (r.ref && !LINEAR_CLOSED.has(r.ref.type)) list.push(r.ref.identifier);
            continue;
          }
          const other = others.get(r.issue);
          if (!other || other.archived || (yield* closed(other, statusOf))) continue;
          const board = boardRows.get(other.board);
          if (board) list.push(identifier(board, other));
        }
        return out;
      });
    return {
      closed,
      waitingOn: (issueId) => Effect.map(waitingOnAll([issueId]), (all) => all.get(issueId) ?? []),
      waitingOnAll,
    } satisfies RunsBlockersService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsViewService.layer));
}
