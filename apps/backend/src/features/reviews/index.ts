// The reviews feature. The agent's side: a run's pull request handed over to the owner's companion to review (runs.db's
// handovers), and the brief of the agent's own review chat. The companion's side: pull requests asked for (`request`, the one
// entry for every source, through `gate`), reviewed in a chat of the agent along the lifecycle machine (`lifecycle`) and
// published as the GitHub App, each step recorded once (`record`) and each review shown through one view (`view`), with the
// companion.db rows of each review.
import { Layer } from 'effect';
import { ReviewsBoxService } from './box.service.ts';
import { ReviewsJobs } from './jobs.ts';
import { ReviewsPullsService } from './pulls.service.ts';
import { ReviewsRunService } from './runs.service.ts';
import { ReviewsService } from './service.ts';

export const ReviewsLayer = Layer.mergeAll(
  ReviewsService.layer,
  ReviewsRunService.layer,
  ReviewsPullsService.layer,
  ReviewsBoxService.layer,
  ReviewsJobs.layer,
);

export { handovers, pullLabels, pulls, reviews, type Handover, type NewHandover } from './schema.ts';
export {
  HANDOVER_STATES,
  handoverOver,
  moveHandover,
  type HandoverEvent,
  type HandoverState,
} from './handover.machine.ts';
export {
  moveStack,
  REVIEW,
  reviewState,
  REVIEW_ENDS,
  REVIEW_STATES,
  STACK,
  WAIT_TEXT,
  WAIT_WHYS,
  type ReviewEvent,
  type ReviewState,
  type StackState,
  type WaitWhy,
} from './review.machine.ts';
export { STEPS, type Recorded, type Step } from './utils/record.ts';
export { batchJob, handoverJob, HandoverData, HANDOVERS_QUEUE, reviewJob, ReviewsJobs, REVIEWS_QUEUE } from './jobs.ts';
export { ReviewsRepository, type Open } from './repository.ts';
export { ReviewsService, type Answer } from './service.ts';
export { ReviewsBoxService, type BoxPlain } from './box.service.ts';
export { ReviewsPullsRepository } from './pulls.repository.ts';
export { ReviewsPullsService } from './pulls.service.ts';
export { ReviewsRunService } from './runs.service.ts';
export { RunStages } from './utils/stages.ts';
export { brief as reviewBrief, size as sizeReview, type BriefOptions } from './utils/plan.ts';
export { reviewFromRow, reviewRow, type ReviewInsert, type ReviewRow } from './utils/rows.ts';
export * from './utils/shapes.ts';
export * as reviewing from './utils/api.ts';
export * as handing from './utils/handovers.ts';
export { startReviews } from './utils/start.ts';
export type { Companion } from './utils/host.ts';
