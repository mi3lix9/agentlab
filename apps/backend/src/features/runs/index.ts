// The runs feature: a Docket pipeline run in its two places. In the agent (Accounts) it is the one owner of the run: runs.db's
// runs and the effects its moves owe, the machine, the owner's events, the reconciler that follows its chats and the drain
// of what it owes. In Docket it is what the agent last reported (run_view) with what Docket asked of it (run_requests)
// shown over it, the card pipeline's rules around them and the owner's actions.
import { Effect, Layer } from 'effect';
import { BoardsRunsService } from '@/features/boards/index.ts';
import { CommentsRunsService } from '@/features/comments/index.ts';
import { IssuesRunsService } from '@/features/issues/index.ts';
import { RunsApprovalService } from './approval.service.ts';
import { RunsAskService } from './ask.service.ts';
import { RunsBlockersService } from './blockers.service.ts';
import { RunsCallService } from './call.service.ts';
import { RunsCardService } from './card.service.ts';
import { RunsController } from './controller.ts';
import { RunsCurrentService } from './current.service.ts';
import { RunsFolderService } from './folder.service.ts';
import { RunsJobs } from './jobs.ts';
import { RunsJobsController } from './jobs.controller.ts';
import { RunsPortsService } from './ports.service.ts';
import { RunsReportService } from './report.service.ts';
import { RunsRequestsService } from './requests.service.ts';
import { RunsService } from './service.ts';
import { RunsStuckService } from './stuck.service.ts';
import { RunsViewService } from './view.service.ts';

// The runs in Docket: what the process needs of them is the database, the Docket base and its jobs, the boards' and
// issues' services, the runs' ports (RunsNoticesService, RunsMentionsService) that the inbox and the mentions fill, and
// the routes' services.
export const RunsDocketLayer = Layer.mergeAll(
  RunsViewService.layer,
  RunsCurrentService.layer,
  RunsBlockersService.layer,
  RunsApprovalService.layer,
  RunsAskService.layer,
  RunsCallService.layer,
  RunsCardService.layer,
  RunsRequestsService.layer,
  RunsReportService.layer,
  RunsStuckService.layer,
  RunsJobs.layer,
  RunsController.layer,
  RunsJobsController.layer,
);

// The runs in the agent's Accounts, and in Docket.
export const RunsLayer = Layer.mergeAll(RunsService.layer, RunsFolderService.layer, RunsDocketLayer);

// The ports the features below the runs declare, as the runs fill them.
export const RunsPortsLayer = Layer.mergeAll(
  Layer.effect(IssuesRunsService, Effect.map(RunsPortsService, IssuesRunsService.make)),
  Layer.effect(BoardsRunsService, Effect.map(RunsPortsService, BoardsRunsService.make)),
  Layer.effect(CommentsRunsService, Effect.map(RunsPortsService, CommentsRunsService.make)),
).pipe(Layer.provide(RunsPortsService.layer));

export { effects, runs } from './schema.ts';
export {
  RunsRepository,
  type EffectRow,
  type NewEffect,
  type NewRun,
  type RunRecord,
  type RunSummary,
  type StoredRun,
} from './repository.ts';
export { noChats, type Binding, type RunChats } from './utils/run-chats.ts';
export { RunsService } from './service.ts';
export { cardOf } from './utils/moves.ts';
export { again, schedule } from './utils/schedule.ts';
export {
  JobConflict,
  JobForbidden,
  JobNotFound,
  NotWaiting,
  QueueUnreachable,
  RunConflict,
  RunForbidden,
  RunMissing,
  RunNotFound,
  RunRefused,
  type CardFailure,
  type DocketError,
} from './errors.ts';
export {
  Deps,
  GitHub,
  Jobs,
  Link,
  liveLayer,
  storageLayer,
  type DocketLink,
  type GitHubCli,
  type RunJobs,
  type Services,
} from './utils/services.ts';
export { stageOf, type PipelineEvent, type PipelineSnapshot } from './machine.ts';
export { resumeToOf, stopOf } from './utils/over.ts';
export { CI_WAITS, HALT_RETRY_MS, PICKUP_MS, type Dispatch, type Facts, type PipelineDeps } from './utils/pipeline.ts';
export { runStagesLayer } from './utils/stages.ts';
export { docketEffects, docketTick, LANE_WORDS, pipelineStall, pipelineStep } from './utils/defs.ts';
export { RunsController } from './controller.ts';
export { RunsFolderService } from './folder.service.ts';
export { RunsViewRepository, type RequestRow } from './view.repository.ts';
export { RunsViewService, type NewRequest, type RunViewsApi } from './view.service.ts';
export { RunsApprovalService } from './approval.service.ts';
export { RunsAskService, type ResumeRow } from './ask.service.ts';
export { RunsBlockersService } from './blockers.service.ts';
export { RunsCallService } from './call.service.ts';
export { RunsCardService, type RunsCardApi } from './card.service.ts';
export { RunsCurrentService } from './current.service.ts';
export { RunsFollowService } from './follow.service.ts';
export { RunsJobs, type RunsJobsApi } from './jobs.ts';
export { RunsJobsController } from './jobs.controller.ts';
export { RunsJobsService } from './jobs.service.ts';
export { RunsMentionsService } from './mentions.service.ts';
export { RunsNoticesService } from './notices.service.ts';
export { RunsPortsService } from './ports.service.ts';
export { RunsReportService } from './report.service.ts';
export { RunsRequestsService } from './requests.service.ts';
export { RunsStuckService } from './stuck.service.ts';
export { isRunning, resumeOf } from '@/core/utils/docket-runs.ts';
export type { RunRow } from './utils/rows.ts';
export type { Report } from './utils/report.ts';
export type { RunCall } from './utils/unreached.ts';
export {
  REQUEST_CAUSES,
  REQUEST_KINDS,
  REQUEST_STATES,
  runRequests,
  runView,
  type RequestPayload,
  type RunAsk,
  type RunHalt,
  type RunPr,
} from './view.schema.ts';
