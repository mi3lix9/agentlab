// What the runs give the features below them (issues, boards, comments): each port those features declare is this
// service's methods, mapped one by one in index.ts. A refusal of the rules a change sets off is a defect there, as the
// change itself was the caller's.
import { Context, Effect, Layer } from 'effect';
import { RunsApprovalService } from './approval.service.ts';
import { RunsBlockersService } from './blockers.service.ts';
import { RunsCardService } from './card.service.ts';
import type { IssueRow } from '@/features/issues/index.ts';
import { RunsCurrentService } from './current.service.ts';
import type { RunRow } from './utils/rows.ts';
import { RunsViewService } from './view.service.ts';

export class RunsPortsService extends Context.Service<
  RunsPortsService,
  {
    readonly runOf: RunsCurrentService['Service']['runOf'];
    readonly runsOf: RunsCurrentService['Service']['runsOf'];
    readonly waitsOn: RunsCurrentService['Service']['waitsOn'];
    // a run as its agent last reported it, with no request shown over it
    readonly reported: (runId: string) => Effect.Effect<RunRow | undefined>;
    readonly ofIssues: (issues: string[]) => Effect.Effect<RunRow[]>;
    readonly waitingOnAll: RunsBlockersService['Service']['waitingOnAll'];
    readonly startWhy: RunsApprovalService['Service']['startWhy'];
    readonly slotsAhead: RunsCardService['Service']['slotsAhead'];
    readonly assigned: (...a: Parameters<RunsCardService['Service']['assigned']>) => Effect.Effect<void>;
    readonly moved: (...a: Parameters<RunsCardService['Service']['moved']>) => Effect.Effect<void>;
    readonly archived: (...a: Parameters<RunsCardService['Service']['archived']>) => Effect.Effect<void>;
    readonly stopRun: (issue: IssueRow, by: string, why: string) => Effect.Effect<void>;
    readonly unblocked: (issueId: string) => Effect.Effect<void>;
    readonly pickUp: (board: string) => Effect.Effect<void>;
    // the agent's owner's comment as a steer request of the run: its id
    readonly steer: (run: string, by: string, comment: string) => Effect.Effect<string>;
  }
>()('agentlab/runs/RunsPortsService') {
  static readonly make = Effect.gen(function* make() {
    const views = yield* RunsViewService;
    const current = yield* RunsCurrentService;
    const blockers = yield* RunsBlockersService;
    const approval = yield* RunsApprovalService;
    const card = yield* RunsCardService;
    return {
      runOf: current.runOf,
      runsOf: current.runsOf,
      waitsOn: current.waitsOn,
      reported: (runId) => Effect.sync(() => views.reported(runId)),
      ofIssues: (issues) => Effect.sync(() => views.ofIssues(issues)),
      waitingOnAll: blockers.waitingOnAll,
      startWhy: approval.startWhy,
      slotsAhead: card.slotsAhead,
      assigned: (...a) => Effect.orDie(card.assigned(...a)),
      moved: (...a) => Effect.orDie(card.moved(...a)),
      archived: (...a) => Effect.orDie(card.archived(...a)),
      stopRun: (issue, by, why) => Effect.asVoid(Effect.orDie(card.stopRun(issue, by, why))),
      unblocked: (issueId) => Effect.orDie(card.unblocked(issueId)),
      pickUp: (board) => Effect.orDie(card.pickUp(board)),
      steer: (run, by, comment) =>
        Effect.sync(() => views.ask({ run, kind: 'steer', cause: 'person', by, payload: { comment } }).id),
    } satisfies RunsPortsService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        RunsViewService.layer,
        RunsCurrentService.layer,
        RunsBlockersService.layer,
        RunsApprovalService.layer,
        RunsCardService.layer,
      ),
    ),
  );
}
