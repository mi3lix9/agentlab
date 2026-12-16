// The conversations feature: what the owner sees of every conversation the companion has, in one service. What a
// conversation can be asked to do (capabilities) and how an ask ends (outcome); the head every thread opens with (head),
// where it opens (placement), where it stands (phases, view) and the threads kept current (threads: open, update).
import { ConversationsService } from './service.ts';

// What the conversations need from the process: nothing, they read only the facts they are given.
export const ConversationsLayer = ConversationsService.layer;

export { ConversationsService } from './service.ts';
export { capabilities, why, type Subject } from './utils/capabilities.ts';
export { head, type Head, type HeadFacts, type HeadKind } from './utils/head.ts';
export { kindOf, type Kind, type KindFacts } from './utils/kinds.ts';
export { AskRefused, done, refused, settle, type Outcome } from './utils/outcome.ts';
export { line, phaseOf, type Phase } from './utils/phases.ts';
export { type Want } from './utils/audience.ts';
export { placement, type PlaceFacts, type Placement } from './utils/placement.ts';
export * as conversations from './utils/conversations.ts';
export { chatSteps, trace, type Other, type TraceEvent, type TraceFacts, type TraceLine } from './utils/trace.ts';
export {
  FAILED_FOR_MS,
  NEEDS_TASK_PHASES,
  needsYou,
  troubleWord,
  view,
  type NeedFacts,
  type View,
  type ViewFacts,
} from './utils/view.ts';
