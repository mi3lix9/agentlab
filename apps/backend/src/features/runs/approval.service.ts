// The agent's owner OKs an issue's text before a run: the ask for it, what it says, and the OK.
import { Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import type { BoardRow } from '@/features/boards/index.ts';
import { IssuesService, textOf, type IssueRow, type PendingStart } from '@/features/issues/index.ts';
import { RunsNoticesService } from './notices.service.ts';
import { startWords } from './utils/approval.ts';
import { RunsViewService } from './view.service.ts';

type About = NonNullable<PendingStart['about']>;

export class RunsApprovalService extends Context.Service<
  RunsApprovalService,
  {
    // an ask's reason in words, with each name as it is now
    readonly startWhy: (about: About) => Effect.Effect<string>;
    // the owner OKs the issue's text as it is now
    readonly approve: (issue: IssueRow, owner: string) => Effect.Effect<void>;
    // the issue waits for its owner's Start, who is told
    readonly askStart: (
      issue: IssueRow,
      board: BoardRow,
      owner: string,
      by: string,
      about: About,
    ) => Effect.Effect<void>;
  }
>()('agentlab/runs/RunsApprovalService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const views = yield* RunsViewService;
    const issues = yield* IssuesService;
    const notices = yield* RunsNoticesService;
    const startWhy = (about: About) =>
      Effect.map(about.who ? issues.nameOf(about.who) : Effect.succeed(''), (name) => startWords(about, name));
    return {
      startWhy,
      approve: (issue, owner) =>
        Effect.sync(() => {
          views.approve(issue.id, owner, textOf(issue));
        }),
      askStart: (issue, board, owner, by, about) =>
        Effect.gen(function* askStart() {
          const why = yield* startWhy(about);
          yield* issues.save(issue.id, { start: { state: 'ask', by, at: now(), why, about } });
          yield* issues.log(issue.id, 'asked', 'pipeline', '', '', `start: ${why}`);
          yield* notices.addNotice({ person: owner, board, issue, kind: 'ask', by: 'pipeline' });
        }),
    } satisfies RunsApprovalService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(RunsViewService.layer));
}
