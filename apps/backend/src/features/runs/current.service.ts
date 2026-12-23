// An issue's current run as a card shows it (utils/current.ts), and what the card says it waits on.
import { stuckQueued } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { isRunning } from '@/core/utils/docket-runs.ts';
import { BoardsAccessService, BoardsService, type BoardRow } from '@/features/boards/index.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import { movedBack } from './utils/current.ts';
import type { RunRow } from './utils/rows.ts';
import { RunsViewService } from './view.service.ts';

export class RunsCurrentService extends Context.Service<
  RunsCurrentService,
  {
    readonly runOf: (issue: IssueRow) => Effect.Effect<RunRow | undefined>;
    // runOf for many issues at once, by issue id
    readonly runsOf: (list: Pick<IssueRow, 'id' | 'board' | 'status'>[]) => Effect.Effect<Map<string, RunRow>>;
    // the line a card shows about its run, and whom it waits on (a board whose people merge by hand: a PR ready to
    // merge waits on the agent's owner, on GitHub)
    readonly waitsOn: (
      issue: IssueRow,
      run: RunRow | undefined,
      viewer: string,
      board: BoardRow,
    ) => Effect.Effect<'' | 'you' | 'someone' | 'stuck'>;
  }
>()('agentlab/runs/RunsCurrentService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const views = yield* RunsViewService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    return {
      runOf: (issue) =>
        Effect.gen(function* runOf() {
          const run = views.latest([issue.id]).get(issue.id);
          if (!run) return undefined;
          const status = yield* boards.status(issue.board, issue.status);
          return movedBack(() => status, issue, run) ? undefined : run;
        }),
      runsOf: (list) =>
        Effect.gen(function* runsOf() {
          const latest = views.latest(list.map((i) => i.id));
          const statusOf = yield* boards.statusLookup([...new Set(list.map((i) => i.board))]);
          const out = new Map<string, RunRow>();
          for (const i of list) {
            const run = latest.get(i.id);
            if (run && !movedBack(statusOf, i, run)) out.set(i.id, run);
          }
          return out;
        }),
      waitsOn: (issue, run, viewer, board) =>
        Effect.gen(function* waitsOn() {
          const agent = issue.assignee?.kind === 'agent' ? issue.assignee.agent : (run?.agent ?? '');
          const owner = yield* access.ownerOf(agent);
          const byHand = run?.stage === 'merge_ok' && board.pipeline.merge === 'never';
          const asks = issue.start?.state === 'ask' || (isRunning(run) && run.ask !== null) || byHand;
          if (asks) return owner === viewer ? 'you' : 'someone';
          if (run?.stage === 'failed' || run?.halt?.state === 'stuck' || issue.linearSync.state === 'error')
            return 'stuck';
          if (stuckQueued(run, now())) return 'stuck';
          return '';
        }),
    } satisfies RunsCurrentService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsViewService.layer));
}
