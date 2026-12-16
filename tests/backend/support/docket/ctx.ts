// What the tests of the Docket service work with: its base (database, clock, cluster, log) and the features' services as
// the Effects they are, with the reads that finish at once as plain calls (`boards`, `access`, `issues`, `comments`,
// `mentions`, `people`) beside them. Made over the services a world's layer holds.
import type { Base } from '#backend/src/core/base.ts';
import type { Docket } from '#backend/src/entry/docket.ts';
import { AgentLinkCallsService } from '#backend/src/features/agent-link/index.ts';
import {
  BoardsAccessService,
  BoardsController,
  BoardsEditService,
  BoardsService,
} from '#backend/src/features/boards/index.ts';
import { CommentsController, CommentsEditService, CommentsService } from '#backend/src/features/comments/index.ts';
import { CompanionsViewService, type CompanionViewApi } from '#backend/src/features/companions/index.ts';
import { FilesController, FilesService } from '#backend/src/features/files/index.ts';
import { InboxNoticesController, InboxNoticesService } from '#backend/src/features/inbox/index.ts';
import {
  IssuesBoardReadController,
  IssuesBoardReadService,
  IssuesController,
  IssuesEditService,
  IssuesReadService,
  IssuesService,
} from '#backend/src/features/issues/index.ts';
import { LinearController, LinearJobs, LinearService } from '#backend/src/features/linear/index.ts';
import { MentionsReportService, MentionsViewService } from '#backend/src/features/mentions/index.ts';
import { PeopleController, PeopleService, PeopleViewerController } from '#backend/src/features/people/index.ts';
import {
  RunsApprovalService,
  RunsAskService,
  RunsBlockersService,
  RunsCallService,
  RunsCardService,
  RunsController,
  RunsCurrentService,
  RunsJobs,
  RunsJobsController,
  RunsReportService,
  RunsRequestsService,
  RunsStuckService,
  RunsViewService,
  type RunViewsApi,
} from '#backend/src/features/runs/index.ts';
import { Context } from 'effect';
import { syncOf, type Sync } from './legacy/run.ts';

// The runs' rules, which the tests call through the world's services.
export interface RunsRules {
  ask: RunsAskService['Service'];
  approval: RunsApprovalService['Service'];
  blockers: RunsBlockersService['Service'];
  call: RunsCallService['Service'];
  card: RunsCardService['Service'];
  current: RunsCurrentService['Service'];
  report: RunsReportService['Service'];
  requests: RunsRequestsService['Service'];
  stuck: RunsStuckService['Service'];
}

export interface Services {
  boards: BoardsService['Service'];
  boardsAccess: BoardsAccessService['Service'];
  boardsEdit: BoardsEditService['Service'];
  issues: IssuesService['Service'];
  issueEdit: IssuesEditService['Service'];
  issueRead: IssuesReadService['Service'];
  boardRead: IssuesBoardReadService['Service'];
  comments: CommentsService['Service'];
  commentsEdit: CommentsEditService['Service'];
  files: FilesService['Service'];
  linear: LinearService['Service'];
  linearJobs: LinearJobs['Service'];
  mentionViews: MentionsViewService['Service'];
  mentionReports: MentionsReportService['Service'];
  people: PeopleService['Service'];
  peopleController: PeopleController['Service'];
  peopleViewer: PeopleViewerController['Service'];
  inboxNotices: InboxNoticesService['Service'];
  inboxNoticesController: InboxNoticesController['Service'];
  boardsController: BoardsController['Service'];
  issuesController: IssuesController['Service'];
  boardReadController: IssuesBoardReadController['Service'];
  commentsController: CommentsController['Service'];
  filesController: FilesController['Service'];
  linearController: LinearController['Service'];
  runsController: RunsController['Service'];
  agentLinkCalls: AgentLinkCallsService['Service'];
  runsJobsController: RunsJobsController['Service'];
  runsJobs: RunsJobs['Service'];
  runsStuck: RunsStuckService['Service'];
  runsRules: RunsRules;
}

export interface Ctx extends Base {
  people: Sync<PeopleService['Service']>;
  companions: CompanionViewApi;
  runs: RunViewsApi;
  services: Services;
  boards: Sync<BoardsService['Service']>;
  access: Sync<BoardsAccessService['Service']>;
  issues: Sync<IssuesService['Service']>;
  comments: Sync<CommentsService['Service']>;
  mentions: Sync<MentionsViewService['Service']>;
}

// The Ctx over the services of a world's layer.
export function ctxOf(base: Base, held: Context.Context<Docket>): Ctx {
  const get = <I extends Docket, S>(tag: Context.Key<I, S>): S => Context.get(held, tag);
  const boards = get(BoardsService);
  const access = get(BoardsAccessService);
  const issues = get(IssuesService);
  const comments = get(CommentsService);
  const mentionViews = get(MentionsViewService);
  const people = get(PeopleService);
  const runsRules: RunsRules = {
    ask: get(RunsAskService),
    approval: get(RunsApprovalService),
    blockers: get(RunsBlockersService),
    call: get(RunsCallService),
    card: get(RunsCardService),
    current: get(RunsCurrentService),
    report: get(RunsReportService),
    requests: get(RunsRequestsService),
    stuck: get(RunsStuckService),
  };
  return {
    ...base,
    people: syncOf(people),
    companions: get(CompanionsViewService),
    runs: get(RunsViewService),
    services: {
      boards,
      boardsAccess: access,
      boardsEdit: get(BoardsEditService),
      issues,
      issueEdit: get(IssuesEditService),
      issueRead: get(IssuesReadService),
      boardRead: get(IssuesBoardReadService),
      comments,
      commentsEdit: get(CommentsEditService),
      files: get(FilesService),
      linear: get(LinearService),
      linearJobs: get(LinearJobs),
      mentionViews,
      mentionReports: get(MentionsReportService),
      people,
      peopleController: get(PeopleController),
      peopleViewer: get(PeopleViewerController),
      inboxNotices: get(InboxNoticesService),
      inboxNoticesController: get(InboxNoticesController),
      boardsController: get(BoardsController),
      issuesController: get(IssuesController),
      boardReadController: get(IssuesBoardReadController),
      commentsController: get(CommentsController),
      filesController: get(FilesController),
      linearController: get(LinearController),
      runsController: get(RunsController),
      agentLinkCalls: get(AgentLinkCallsService),
      runsJobsController: get(RunsJobsController),
      runsJobs: get(RunsJobs),
      runsStuck: get(RunsStuckService),
      runsRules,
    },
    boards: syncOf(boards),
    access: syncOf(access),
    issues: syncOf(issues),
    comments: syncOf(comments),
    mentions: syncOf(mentionViews),
  };
}
