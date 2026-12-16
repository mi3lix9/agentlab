// The chat-state feature: every T3 chat the companion opens is tied to the record that owns it, and the one rule for the
// state a chat should be in (active while its record works or waits on the owner, settled once it is done) is applied
// in code when the record's phase changes, and by a reconcile job for what a missed event or a restart left. Owners
// (tasks, reviews, product-update drafts) register what their records want; they never settle a chat themselves.
import { ChatStateService } from './service.ts';

// What the chat states need from the process: the companion's database.
export const ChatStateLayer = ChatStateService.layer;

export { ChatStateRepository, type ChatStates } from './repository.ts';
export { chatStates, OWNER_TYPES, type ChatStateRow, type Kept, type OwnerType } from './schema.ts';
export { ChatStateService } from './service.ts';
export * as chatState from './utils/manager.ts';
export type { Owner, Resolver, Tracked } from './utils/manager.ts';
export {
  DRAFT_STATUSES_WANT,
  REVIEW_STATES_WANT,
  TASK_PHASES,
  wanted,
  type ChatWant,
  type DraftStatus,
  type Subject,
  type Want,
} from './utils/rule.ts';
