// The inbox feature: what needs the person (Home's Needs you), the rows they put off for later (the hub's side), and the
// notices Docket keeps for them (Docket's side, in docket.db).
import { Effect, Layer } from 'effect';
import { BoardsNoticesService } from '@/features/boards/index.ts';
import { CommentsNoticesService } from '@/features/comments/index.ts';
import { IssuesNoticesService } from '@/features/issues/index.ts';
import { MentionsNoticesService } from '@/features/mentions/index.ts';
import { RunsNoticesService } from '@/features/runs/index.ts';
import { InboxController } from './controller.ts';
import { InboxDocketController } from './docket.controller.ts';
import { InboxInternalController } from './internal.controller.ts';
import { InboxNoticesController } from './notices.controller.ts';
import { InboxNoticesService } from './notices.service.ts';
import { InboxService } from './service.ts';

// The hub's side: the snoozes over hub.db (it needs the database and the hub's base).
export const InboxLayer = Layer.mergeAll(InboxService.layer, InboxController.layer);

// Docket's side: the notices over docket.db (it needs the database).
export const InboxNoticesLayer = Layer.mergeAll(InboxNoticesService.layer, InboxNoticesController.layer);

// The ports the features below the notices declare, as the notices fill them.
export const InboxPortsLayer = Layer.mergeAll(
  Layer.effect(
    IssuesNoticesService,
    Effect.map(InboxNoticesService, (n) => IssuesNoticesService.make({ tellClosed: n.tellClosed })),
  ),
  Layer.effect(
    RunsNoticesService,
    Effect.map(InboxNoticesService, (n) =>
      RunsNoticesService.make({ addNotice: n.addNotice, tellClosed: n.tellClosed }),
    ),
  ),
  Layer.effect(
    BoardsNoticesService,
    Effect.map(InboxNoticesService, (n) =>
      BoardsNoticesService.make({
        invited: (person, board, by) => n.addNotice({ person, board, issue: null, kind: 'invite', by: `person:${by}` }),
      }),
    ),
  ),
  Layer.effect(
    CommentsNoticesService,
    Effect.map(InboxNoticesService, (n) => CommentsNoticesService.make({ followers: n.followers, tell: n.addNotice })),
  ),
  Layer.effect(
    MentionsNoticesService,
    Effect.map(InboxNoticesService, (n) =>
      MentionsNoticesService.make({ replied: (reply) => n.addNotice({ ...reply, kind: 'reply' }) }),
    ),
  ),
).pipe(Layer.provide(InboxNoticesService.layer));

// The hub's side over Docket: its API forwarded, and the listener for its notices (they need the display's viewer).
export const InboxDocketLayer = Layer.mergeAll(InboxDocketController.layer, InboxInternalController.layer);

export {
  InboxDocketClient,
  type DocketApi,
  type DocketListeners,
  type DocketNeeds,
  type Forwarded,
} from './docket.client.ts';
export { InboxDocketController, type DocketForwardOptions } from './docket.controller.ts';
export { InboxInternalController } from './internal.controller.ts';
export { notifyDocket } from './utils/docket.ts';
export { NoticeNotFound, WhichRow } from './errors.ts';
export { InboxController } from './controller.ts';
export { InboxNoticesController } from './notices.controller.ts';
export { InboxNoticesJobs } from './notices.jobs.ts';
export { InboxHubAddress } from './utils/hub.ts';
export { InboxNoticesRepository, type NoticeRow } from './notices.repository.ts';
export { InboxNoticesService, type NewNoticeInput } from './notices.service.ts';
export { InboxRepository } from './repository.ts';
export { snoozes } from './schema.ts';
export { InboxService, MAX_DAYS } from './service.ts';
export type { InboxApi } from './utils/api.ts';
export {
  count,
  needs,
  retryWords,
  reviewOfClosedPr,
  secretNeeds,
  T3_WAIT_WARN_H,
  waiting,
  watchAsks,
  type Asking,
  type FailedJobs,
  type NeedItem,
  type NeedSources,
  type ShownDecision,
  type Tone,
} from './utils/needs.ts';
export { actorOf, excerptOf, noticeView, type NoticeKind } from './utils/notices.ts';
export { notices } from './docket.schema.ts';
