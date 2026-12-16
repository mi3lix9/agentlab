// What a run's stage does to its issue: the status follows it, and a synced board's change goes to Linear.
import { ROLE_OF_STAGE, type Stage } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { BoardsService, type BoardRow, type StatusMissing } from '@/features/boards/index.ts';
import { IssuesService, type IssueNotFound, type IssueRow } from '@/features/issues/index.ts';
import { RunsNoticesService } from './notices.service.ts';
import { RunsViewService } from './view.service.ts';

export class RunsFollowService extends Context.Service<
  RunsFollowService,
  {
    // the issue's status follows its run's stage (blocked, stopped and failed leave it where it is)
    readonly follow: (
      issue: IssueRow,
      board: BoardRow,
      stage: Stage,
      by: string,
    ) => Effect.Effect<void, IssueNotFound | StatusMissing>;
  }
>()('agentlab/runs/RunsFollowService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const views = yield* RunsViewService;
    const boards = yield* BoardsService;
    const issues = yield* IssuesService;
    const notices = yield* RunsNoticesService;
    return {
      follow: (issue, board, stage, by) =>
        Effect.gen(function* follow() {
          const role = ROLE_OF_STAGE[stage];
          if (!role) return;
          const to = yield* boards.roleStatus(board.id, role);
          if (issue.status === to.id) return;
          const from = yield* boards.status(board.id, issue.status);
          const at = now();
          views.moveIssue(issue.id, {
            status: to.id,
            entered: at,
            updated: at,
            position: yield* issues.positionBefore(board.id, to.id, undefined, issue.id),
          });
          yield* issues.log(issue.id, 'moved', by, from?.name ?? '', to.name, '', { cause: 'run' });
          yield* notices.tellClosed(yield* issues.get(issue.id), board, from, to, by);
          yield* issues.pushLinear(board, issue); // else Linear keeps the old state, and its next pull moves the card back
        }),
    } satisfies RunsFollowService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsViewService.layer));
}
