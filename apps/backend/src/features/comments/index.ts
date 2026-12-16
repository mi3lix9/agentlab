// The comments feature: what people and agents write on an issue, with its threads, mentions and reactions.
import { Effect, Layer } from 'effect';
import { IssuesCommentsService } from '@/features/issues/index.ts';
import { CommentsController } from './controller.ts';
import { CommentsEditService } from './edit.service.ts';
import { CommentsService } from './service.ts';

// What the comments need from the process: the database, its transactions, the Docket base, its jobs, the people's and
// companions' services, the boards' and issues' services, and the three ports below (the runs and the inbox provide them).
export const CommentsLayer = Layer.mergeAll(CommentsService.layer, CommentsEditService.layer, CommentsController.layer);

// The port the issues declare, as the comments fill it.
export const CommentsPortsLayer = Layer.effect(
  IssuesCommentsService,
  Effect.map(CommentsService, (c) => IssuesCommentsService.make({ counts: c.counts, commentsOf: c.commentsOf })),
).pipe(Layer.provide(CommentsService.layer));

export { CommentsController } from './controller.ts';
export { CommentsEditService } from './edit.service.ts';
export { CommentForbidden, CommentNotFound, CommentRefused } from './errors.ts';
export { CommentsMentionsService } from './mentions.service.ts';
export { CommentsNoticesService } from './notices.service.ts';
export { CommentsRepository } from './repository.ts';
export { CommentsRunsService } from './runs.service.ts';
export { comments, reactions, type CommentAuthor } from './schema.ts';
export { CommentsService } from './service.ts';
export { authorKey, linearName } from './utils/author.ts';
export type {
  Asked,
  CommentOptions,
  CommentPatch,
  CommentRow,
  CommentView,
  NewComment,
  ReactionRow,
  ReactionView,
} from './utils/types.ts';
