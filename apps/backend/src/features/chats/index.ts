// The chats feature: the agent's T3 chats on every side of the cluster. The agent's Accounts app keeps whose each chat is
// (runs.db's chats), answers what the rest of agentlab asks of its T3 (the owner's `runtime` routes) and serves the
// companions' bridge; the hub keeps what each agent's chats are doing; a companion reaches the bridge through its client
// and routes each new chat to a project. Only the accounts entry imports @agentlab/t3: everything here reaches T3
// through the Ctx's T3 access, so the hub and the companion load this index without it.
import { Layer } from 'effect';
import { ChatsActivityService } from './activity.service.ts';
import { ChatsBridgeController } from './bridge.controller.ts';
import { ChatsBridgeService } from './bridge.service.ts';
import { ChatsRepository } from './repository.ts';
import { ChatsRuntimeController } from './runtime.controller.ts';
import { ChatsRuntimeService } from './runtime.service.ts';
import { ChatsService } from './service.ts';
import { ChatsTriageService } from './triage.service.ts';

export const ChatsLayer = Layer.mergeAll(
  ChatsService.layer,
  ChatsActivityService.layer,
  ChatsRuntimeService.layer,
  ChatsTriageService.layer,
  ChatsBridgeService.layer,
  ChatsRuntimeController.layer,
  ChatsBridgeController.layer,
);

export { CHAT_PURPOSES, chats, type Chat, type ChatPurpose } from './schema.ts';
export { ChatsRepository };
export { ChatsService, GRANT_WAIT_MS, START_KEPT_MS, type BridgeStart, type MentionStart } from './service.ts';
export {
  ChatsActivityService,
  LIVE_FRESH,
  NEWEST_TTL_MS,
  type FailedChat,
  type Live,
  type PausedChat,
  type RunningChat,
  type SinceFailing,
  type T3ActivityApi,
} from './activity.service.ts';
export { ChatsRuntimeService, type RuntimeApi } from './runtime.service.ts';
export { ChatsRuntimeController };
export { ChatsBridgeController };
export { ChatsBridgeService };
export { ChatsTriageService };
export { ChatsJobs } from './jobs.ts';
export { cancelledRuns } from './utils/activity.ts';
export {
  ChatsActivityHost,
  ChatsRuntimeHost,
  type ActivityOf,
  type Cancelled,
  type CancelledOf,
  type WatchOf,
} from './utils/hosts.ts';
export { type BridgeDeps } from './utils/bridge.ts';
export { useCompanions } from './utils/companions.ts';
export { answerOf } from './utils/answer.ts';
export { release } from './utils/defs.ts';
export { HEADLESS, IMAGE_MAX, IMAGE_TYPES } from './utils/triage.ts';
export * as bridgeClient from './utils/bridge-client.ts';
export { realChats, type Chats, type ChatRuns, type Sent, type Tree, type Turn } from './utils/chats.ts';
export { describeApproval, describeQuestion, requestItem } from './utils/pending.ts';
export * as projects from './utils/projects.ts';
