// The mentions feature: a companion @mentioned on a Docket issue. In the agent (Accounts) it runs as a T3 chat in its role
// (runs.db's mentions), driven by its machine. In Docket it is the mention as its agent reports it (mention_runs, a
// projection of those) and the ask that starts it.
import { Effect, Layer } from 'effect';
import { BoardsMentionsService } from '@/features/boards/index.ts';
import { CommentsMentionsService } from '@/features/comments/index.ts';
import { IssuesMentionsService } from '@/features/issues/index.ts';
import { MentionsReportService } from './report.service.ts';
import { MentionsService } from './service.ts';
import { MentionsViewService } from './view.service.ts';

// The agent's: what it needs from the process is the database (runs.db) and the MentionHost.
export const MentionsLayer = MentionsService.layer;

// Docket's asks: the database (docket.db), the Docket base and its jobs, and the issues' services.
export const MentionViewLayer = MentionsViewService.layer;

// Docket's reports: over the comments' changes, which ask through the view above, and the notices port the inbox fills.
export const MentionReportLayer = MentionsReportService.layer;

// The ports the features below the mentions declare, as the mentions fill them.
export const MentionsPortsLayer = Layer.mergeAll(
  Layer.effect(
    IssuesMentionsService,
    Effect.map(MentionsViewService, (m) => IssuesMentionsService.make({ mentionsOf: m.mentionsOf })),
  ),
  Layer.effect(
    CommentsMentionsService,
    Effect.map(MentionsViewService, (m) =>
      CommentsMentionsService.make({ ask: (a) => Effect.asVoid(m.ask(a)), lastAsked: m.lastAsked }),
    ),
  ),
  Layer.effect(
    BoardsMentionsService,
    Effect.map(MentionsViewService, (m) => BoardsMentionsService.make({ dropOfBoard: m.dropOfBoard })),
  ),
).pipe(Layer.provide(MentionsViewService.layer));

export { MentionHostUnreachable, MentionNotFound, MentionRefused } from './errors.ts';
export {
  freshMention,
  MENTION_STATES,
  mentionMachine,
  mentionState,
  moveMention,
  reportOf,
  restoreMention,
  type MentionContext,
  type MentionEvent,
  type MentionSnapshot,
  type MentionState,
} from './machine.ts';
export { MentionsRepository } from './repository.ts';
export { mentions, type MentionRow } from './schema.ts';
export { MentionsService } from './service.ts';
export { mentionRun } from './utils/defs.ts';
export { MentionHost } from './utils/host.ts';
export { stopChatOn } from './utils/stop.ts';
export { GIVE_UP_MS, handoff, MAX_CHATS } from './utils/run.ts';
export type {
  Checkpoint,
  Mention,
  MentionCall,
  MentionFailure,
  MentionHostApi,
  MentionReport,
  MentionSummary,
} from './utils/types.ts';
export { MentionsNoticesService } from './notices.service.ts';
export { MentionsReportService } from './report.service.ts';
export { MentionsViewRepository } from './view.repository.ts';
export { mentionRuns, type MentionViewRow } from './view.schema.ts';
export { MentionsViewService } from './view.service.ts';
