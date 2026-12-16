// A report from the agent that runs a run: the one writer of run_view's execution columns. The stage moves only along
// the stages, the issue follows, and what Docket asked of the run is done once the report shows it taken.
import type { IssueBrief } from '@agentlab/core/docket-link';
import { canMove, RUNNING } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import type { z } from 'zod';
import { DocketBase } from '@/core/docket-base.ts';
import { BoardsAccessService, BoardsService } from '@/features/boards/index.ts';
import { IssuesService } from '@/features/issues/index.ts';
import { RunsCardService } from './card.service.ts';
import { RunsCurrentService } from './current.service.ts';
import { RunConflict, RunNotFound, type CardFailure } from './errors.ts';
import { RunsFollowService } from './follow.service.ts';
import { RunsNoticesService } from './notices.service.ts';
import { RunsRequestsService } from './requests.service.ts';
import { haltAfter, late, resumeToOf, type Report } from './utils/report.ts';
import { RunsViewService } from './view.service.ts';

export class RunsReportService extends Context.Service<
  RunsReportService,
  {
    readonly report: (agent: string, input: Report) => Effect.Effect<void, RunNotFound | RunConflict | CardFailure>;
    // an issue as it is now, for an agent that has a run of it (null: no such issue, or none of the agent's runs is for it)
    readonly issueFor: (agent: string, id: string) => Effect.Effect<z.input<typeof IssueBrief> | null>;
  }
>()('agentlab/runs/RunsReportService') {
  static readonly make = Effect.gen(function* make() {
    const { now } = yield* DocketBase;
    const views = yield* RunsViewService;
    const boards = yield* BoardsService;
    const access = yield* BoardsAccessService;
    const issues = yield* IssuesService;
    const current = yield* RunsCurrentService;
    const following = yield* RunsFollowService;
    const requests = yield* RunsRequestsService;
    const card = yield* RunsCardService;
    const notices = yield* RunsNoticesService;
    return {
      issueFor: (agent, id) =>
        Effect.gen(function* issueFor() {
          if (!views.ofIssues([id]).some((r) => r.agent === agent)) return null;
          const issue = yield* issues.byId(id);
          const board = issue && (yield* boards.byId(issue.board));
          return issue && board ? yield* issues.brief(issue, board) : null;
        }),
      report: (agent, input) =>
        Effect.gen(function* report() {
          const run = views.reported(input.runId);
          if (!run || run.agent !== agent) {
            return yield* new RunNotFound({ message: `No run ${input.runId} of ${agent}.` });
          }
          // the agent's outbox numbers its reports: one it sent again, or one a newer report overtook, changes nothing
          if (input.seq !== undefined && input.seq <= run.seq) return;
          const seq = input.seq ?? run.seq;
          if (late(run, input.stage, views.pending(run.id))) {
            views.save(run.id, { seq });
            return;
          }
          if (input.stage !== run.stage && !canMove(run.stage, input.stage)) {
            return yield* new RunConflict({ message: `A run can’t go from ${run.stage} to ${input.stage}.` });
          }
          const issue = yield* issues.get(run.issue);
          const board = yield* boards.get(issue.board);
          const over = !RUNNING.includes(input.stage);
          const ask = over ? null : input.ask ? { kind: input.ask.kind, text: input.ask.text, at: now() } : null;
          const kept = haltAfter(run, input);
          if ('conflict' in kept) return yield* new RunConflict({ message: kept.conflict });
          const { halt } = kept;
          // on a running stage, a report that only sets or clears the wait leaves the rest (its detail, its ask) as it is
          const waitOnly = input.wait !== undefined && input.stage === run.stage && input.stage !== 'queued' && !over;
          // a running stage keeps the wait its chat's usage limit set until it is cleared or the stage moves on
          const keeps = input.stage !== 'queued' && input.stage === run.stage && !over;
          const wait = keeps && input.wait === undefined ? run.wait : (input.wait ?? null);
          // a run that reached its chat again is no longer something to resume; one that failed on the way keeps where it was
          const reached = RUNNING.includes(input.stage) && input.stage !== 'queued';
          views.save(run.id, {
            stage: input.stage,
            detail: waitOnly ? run.detail : input.detail,
            ...(input.pr ? { pr: input.pr } : {}),
            ...(input.picked !== undefined ? { picked: input.picked } : {}),
            ask: waitOnly ? run.ask : ask,
            halt: waitOnly ? run.halt : halt,
            wait,
            ...(reached ? { resumeTo: '', stopCause: '', stopBy: '' } : {}),
            ...resumeToOf(input),
            ...(input.stopCause !== undefined ? { stopCause: input.stopCause, stopBy: input.stopBy ?? '' } : {}),
            ...(RUNNING.includes(input.stage) ? { dismissed: false } : {}),
            ...(input.stage === 'merge_ok' ? {} : { mergeAt: 0 }),
            seq,
            updated: now(),
          });
          yield* requests.settle(run, views.reported(run.id) ?? run);
          const by = `agent:${agent}`;
          if (input.stage !== run.stage) yield* issues.log(issue.id, 'stage', by, run.stage, input.stage, input.detail);
          // detail: what the agent saw in T3 (its refusal raw, which the hub words plainly)
          if (halt && halt.state !== run.halt?.state) {
            yield* issues.log(issue.id, 'halt', by, run.halt?.state ?? '', halt.state, halt.why);
          }
          if ((yield* current.runOf(issue))?.id === run.id) yield* following.follow(issue, board, input.stage, by);
          if (input.stage === 'merged') yield* card.released(issue.id);
          const owner = yield* access.ownerOf(agent);
          if (ask && owner && (run.ask?.kind !== ask.kind || run.ask.text !== ask.text)) {
            yield* issues.log(issue.id, 'asked', by, '', '', `${ask.kind}: ${ask.text.slice(0, 300)}`);
            yield* notices.addNotice({ person: owner, board, issue, kind: 'ask', by: { kind: 'agent', agent } });
          }
          if (over) yield* card.nextWaiting(agent, board);
          if (over) yield* card.pickUp(board.id);
        }),
    } satisfies RunsReportService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        RunsViewService.layer,
        RunsCurrentService.layer,
        RunsFollowService.layer,
        RunsRequestsService.layer,
        RunsCardService.layer,
      ),
    ),
  );
}
