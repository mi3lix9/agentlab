// What the Docket MCP tools ask of the runs: an issue's current run and whether it is closed or running, what blocks it
// and why its start waits.
import { Context, Effect, Layer } from 'effect';
import type { IssueRow, PendingStart } from '@/features/issues/index.ts';
import {
  isRunning,
  RunsApprovalService,
  RunsBlockersService,
  RunsCurrentService,
  type RunRow,
} from '@/features/runs/index.ts';

export class DocketMcpRunsService extends Context.Service<
  DocketMcpRunsService,
  {
    // done, canceled or a duplicate
    readonly closed: (issue: IssueRow) => Effect.Effect<boolean>;
    // the issue's current run, as a card shows it
    readonly current: (issue: IssueRow) => Effect.Effect<RunRow | undefined>;
    // whether an agent is working on the issue now
    readonly running: (issue: IssueRow) => Effect.Effect<boolean>;
    // the open issues that block it, by identifier
    readonly waitingOn: (issue: string) => Effect.Effect<string[]>;
    // a start waiting for its owner's OK, in words
    readonly startWhy: (about: NonNullable<PendingStart['about']>) => Effect.Effect<string>;
  }
>()('agentlab/docket-mcp/DocketMcpRunsService', {
  make: Effect.gen(function* make() {
    const current = yield* RunsCurrentService;
    const blockers = yield* RunsBlockersService;
    const approval = yield* RunsApprovalService;
    return {
      closed: (issue) => blockers.closed(issue),
      current: current.runOf,
      running: (issue) => Effect.map(current.runOf(issue), isRunning),
      waitingOn: blockers.waitingOn,
      startWhy: approval.startWhy,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(RunsCurrentService.layer, RunsBlockersService.layer, RunsApprovalService.layer)),
  );
}
