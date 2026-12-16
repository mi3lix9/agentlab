// The boards feature: boards, their members, invitations and grants, statuses, labels, projects, views and pipeline.
import { Layer } from 'effect';
import { BoardsAccessService } from './access.service.ts';
import { BoardsController } from './controller.ts';
import { BoardsEditService } from './edit.service.ts';
import { BoardsService } from './service.ts';

// What the boards need from the process: the database, its transactions, the Docket base and jobs, the people, and the
// ports to what lies above them (issues, runs, notices, what a deleted board leaves), which those features provide.
export const BoardsLayer = Layer.mergeAll(
  BoardsService.layer,
  BoardsAccessService.layer,
  BoardsEditService.layer,
  BoardsController.layer,
);

export { BoardsAccessService } from './access.service.ts';
export { BoardsController } from './controller.ts';
export { BoardsEditService, type ViewInput } from './edit.service.ts';
export { BoardForbidden, BoardNotFound, BoardRefused, StatusMissing } from './errors.ts';
export { BoardsGoneService } from './gone.service.ts';
export { BoardsIssuesService } from './issues.service.ts';
export { BoardsMentionsService } from './mentions.service.ts';
export { BoardsNoticesService } from './notices.service.ts';
export { BoardsPeopleService } from './people.service.ts';
export { BoardsRunsService } from './runs.service.ts';
export {
  BoardsRepository,
  type GrantRow,
  type InviteRow,
  type NewProject,
  type NewStatus,
  type ProjectRow,
  type ViewRow,
} from './repository.ts';
export {
  LINEAR_JOB_KINDS,
  LINEAR_JOB_STATES,
  LINEAR_STATES,
  boardLinear,
  boardLinearTeams,
  boardPipeline,
  boards,
  grants,
  invites,
  labels,
  linearJobs,
  members,
  projects,
  statuses,
  views,
  type LinearPerson,
  type LinearRepair,
  type LinearSettings,
  type PipelineSettings,
} from './schema.ts';
export { BoardsService } from './service.ts';
export { actorOf, assignedTo, ownerIn, whoKey } from './utils/access.ts';
export { newBoard } from './utils/board.ts';
export { cap, lower } from './utils/levels.ts';
export { LINEAR_OFF } from './utils/linear.ts';
export { DEFAULT_PIPELINE } from './utils/pipeline.ts';
export { statusProblem, tidyStatuses, type StatusInput } from './utils/statuses.ts';
export type { AgentWho, BoardColumns, BoardRow, Level, PersonWho, StatusOf, StatusRow, Who } from './utils/types.ts';
