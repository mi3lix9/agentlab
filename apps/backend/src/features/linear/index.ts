// The Linear feature: boards' connection to Linear, the pull and push of their issues, and the ledger of what Docket
// pushed (which tells Docket's own echo from someone's move). The rows it keeps are the boards' and the issues'.
import { Layer } from 'effect';
import { LinearController } from './controller.ts';
import { LinearJobs } from './jobs.ts';
import { LinearService } from './service.ts';

// What Linear needs from the process: the boards', issues' and comments' services, the Docket base, its jobs and its
// Transaction, the runs' IssuesRunsService, where the keys are kept (LinearKeysService.layer(secrets)) and Linear itself: the real LinearClient.layer,
// or a client of the tests' own.
export const LinearLayer = Layer.mergeAll(LinearService.layer, LinearController.layer, LinearJobs.layer);

export { LinearController } from './controller.ts';
export { LinearNotFound, LinearRefused, LinearUnreachable } from './errors.ts';
export { LinearJobs } from './jobs.ts';
export { LinearKeysService } from './keys.service.ts';
export { LinearClient } from './linear.client.ts';
export { LinearService, type LinearOps } from './service.ts';
export { REPAIR_VERSION } from './utils/pull.ts';
export type {
  IssueInput,
  LinearApi,
  LinearClientApi,
  LinearCommentRow,
  LinearIssue,
  LinearRelation,
  LinearStateRow,
  LinearTeam,
  LinearUploadTarget,
} from './utils/types.ts';
