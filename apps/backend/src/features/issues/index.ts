// The issues feature: issues made, edited, moved, related, linked, archived and followed, singly and in bulk, and what
// people see of them and of the boards that hold them.
import { Effect, Layer } from 'effect';
import { BoardsIssuesService } from '@/features/boards/index.ts';
import { IssuesBoardReadController } from './board-read.controller.ts';
import { IssuesBoardReadService } from './board-read.service.ts';
import { IssuesController } from './controller.ts';
import { IssuesEditService } from './edit.service.ts';
import { IssuesReadService } from './read.service.ts';
import { IssuesService } from './service.ts';

// What the issues need from the process: the database, its transactions, the Docket base and jobs, and the ports to
// what lies above them (runs, comments, mentions, notices), which those features provide.
export const IssuesLayer = Layer.mergeAll(
  IssuesService.layer,
  IssuesEditService.layer,
  IssuesReadService.layer,
  IssuesBoardReadService.layer,
  IssuesController.layer,
  IssuesBoardReadController.layer,
);

// The port the boards declare, as the issues fill it.
export const IssuesPortsLayer = Layer.effect(
  BoardsIssuesService,
  Effect.gen(function* boardsIssues() {
    const issues = yield* IssuesService;
    const edit = yield* IssuesEditService;
    return BoardsIssuesService.make({
      keepKeys: issues.keepKeys,
      moveOrphaned: issues.moveOrphaned,
      dropAgentsOf: edit.dropAgentsOf,
      ofBoard: issues.ofBoard,
      dropRelations: issues.dropRelations,
    });
  }),
).pipe(Layer.provide(Layer.mergeAll(IssuesService.layer, IssuesEditService.layer)));

export { IssuesBoardReadController } from './board-read.controller.ts';
export { IssuesBoardReadService, type ToolEntry } from './board-read.service.ts';
export { IssuesCommentsService } from './comments.service.ts';
export { IssuesCompanionsService } from './companions.service.ts';
export { IssuesController } from './controller.ts';
export { IssuesEditService } from './edit.service.ts';
export { IssueForbidden, IssueNotFound, IssueRefused } from './errors.ts';
export { IssuesMentionsService } from './mentions.service.ts';
export { IssuesNoticesService } from './notices.service.ts';
export { IssuesReadService } from './read.service.ts';
export { IssuesRunsService } from './runs.service.ts';
export {
  IssuesRepository,
  type HistoryRow,
  type LinkEntryRow,
  type NewHistory,
  type NewLinkEntry,
  type NewRelation,
  type RelationRow,
} from './repository.ts';
export {
  START_ABOUTS,
  START_STATES,
  cycles,
  history,
  issueLabels,
  issues,
  links,
  milestones,
  SYNC_STATES,
  issueLinear,
  linearPushes,
  redirects,
  relations,
  subscribers,
  type Approved,
  type Cycle,
  type LinearRef,
  type LinearSync,
  type LinkPr,
  type PendingStart,
} from './schema.ts';
export { IssuesService } from './service.ts';
export { briefOf } from './utils/brief.ts';
export { CLOSED_DAYS, CLOSED_PAGE } from './utils/board-view.ts';
export type { CardParts, Lookups } from './utils/card.ts';
export { keyOf } from './utils/history.ts';
export { identifier } from './utils/identifier.ts';
export { LINK_KEYS, NO_LINK, linkOf, nextRev, type IssueLink, type Push } from './utils/linear.ts';
export { githubPr, prOf } from './utils/pr.ts';
export { sameWords, textOf } from './utils/text.ts';
export { dueMs } from './utils/rows.ts';
export type {
  ArchivedView,
  BulkValues,
  Fields,
  IssueColumns,
  IssueRow,
  IssueValues,
  Joined,
  LinkRow,
  LinkView,
  Milestone,
  MoveOutcome,
  NewIssue,
  RefView,
  RelationView,
} from './utils/types.ts';
