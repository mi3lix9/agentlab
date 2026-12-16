// The companions feature: the owner's companions (Leafy and others) on every side of the cluster. Accounts keeps their
// records, the hub shows and edits them, the host's watcher acts on the requests an agent files for their bots, the
// companion process keeps its settings in its companion.db, Docket knows them as mentionable people, and the agent
// runs the `companion` command. The routing rules and notices of a companion are the routing-rules feature's.
import { Layer } from 'effect';
import { CompanionsApiService } from './api.service.ts';
import { CompanionsCli } from './cli.ts';
import { CompanionsHubController } from './hub.controller.ts';
import { CompanionsMigrationService } from './migration.service.ts';
import { CompanionsPassService } from './pass.service.ts';
import { CompanionsProcessService } from './process.service.ts';
import { CompanionsReaderRepository } from './reader.repository.ts';
import { CompanionsRequestsService } from './requests.service.ts';
import { CompanionsSettingsRepository } from './settings.repository.ts';
import { CompanionsViewService } from './view.service.ts';
import { CompanionsWiringService } from './wiring.service.ts';

export { CompanionsApiService } from './api.service.ts';
export { CompanionsMigrationService, type CompanionsMigrationApi } from './migration.service.ts';
export type { Step } from './migrations/first-start.ts';
export { CompanionsPassService } from './pass.service.ts';
export { CompanionsProcessService } from './process.service.ts';
export { CompanionsWiringService } from './wiring.service.ts';
export { attach as attachCompanion, settingsAccess } from './utils/process.ts';
export * as asks from './utils/asks.ts';
export * as hubApi from './utils/api.ts';
export * as jobCommands from './utils/job-commands.ts';
export * as memory from './utils/memory.ts';
export * as publish from './utils/publish.ts';
export * as routing from './utils/routing.ts';
export * as sensing from './utils/pass.ts';
export * as wiring from './utils/wiring.ts';
export {
  CompanionInvalid,
  CompanionRefused,
  CompanionSettingsChanged,
  CompanionSettingsRefused,
  UnknownCompanionSetting,
} from './errors.ts';
export { CompanionsAsksClient, HubAsk, type AskBox, type CompanionAsksApi } from './asks.client.ts';
export { CompanionsCli } from './cli.ts';
export { CompanionsHubController } from './hub.controller.ts';
export { Command } from './utils/companion-command.ts';
export { CompanionsHubService, type HubCompanionsApi, type HubCompanionsOptions } from './hub.service.ts';
export { CompanionsReaderRepository, type CompanionReads } from './reader.repository.ts';
export { CompanionsRecordsClient } from './records.client.ts';
export { CompanionsRequestsService, type QueueRequest } from './requests.service.ts';
export {
  CompanionsSettingsService,
  LEFTOVER_FILE,
  type SettingsChange,
  type SettingsOptions,
} from './settings.service.ts';
export { CompanionsSettingsRepository, type StoredSettings } from './settings.repository.ts';
export {
  CompanionsViewRepository,
  type AgentRow,
  type CompanionRow,
  type CompanionViewStore,
} from './view.repository.ts';
export {
  CompanionsViewService,
  type CompanionInput,
  type CompanionView,
  type CompanionViewApi,
} from './view.service.ts';
export * as channelHooks from './utils/channel-hooks.ts';
export {
  EMPTY,
  EVENTS_SHOWN,
  LINES_SHOWN,
  POLLS_SHOWN,
  TASK_KINDS,
  TASK_OUTCOMES,
  TASKS_SHOWN,
  type Board,
  type Case,
  type CasePage,
  type CaseShow,
  type EventRow,
  type Json,
  type Task,
  type TaskCounts,
  type TaskKind,
  type TaskOutcome,
  type TaskPage,
} from './utils/companion-db.ts';
export {
  CODE,
  defaults,
  options,
  run,
  SLACK_MANIFEST,
  SLACK_NEW_APP,
  STATE,
  USAGE,
  type Deps,
  type Options,
  type Records,
} from './utils/command.ts';
export { LIVE, names } from './utils/live.ts';
export { tail } from './utils/log.ts';
export * as records from './utils/records.ts';
export {
  answerAgent,
  channelRefusal,
  companionsOf,
  intake,
  OLD_REQUEST,
  requestOf,
  shownOf,
  take,
  takeOld,
  writeResult,
  type Answer,
  type Shown,
} from './utils/requests.ts';
export {
  askedIn,
  companionCases,
  companionLogs,
  companionPage,
  companionSecrets,
  companionTask,
  companionTasks,
  faces,
  health,
  LEDGER_SHOWN,
  outcome,
  OUTCOMES,
  reviewSummary,
  type Outcome,
} from './utils/screens.ts';
export {
  checked,
  DMS,
  LIVE_WITHIN_MS,
  LOG_TAIL,
  stateOf,
  withoutWorkspaceModes,
  WORKSPACE_CHOICES,
  type AppLink,
  type Companion,
  type Feature,
  type Setting,
  type State,
  type TemplateUpdate,
} from './utils/view.ts';
export { agents as docketAgents, companions as docketCompanions } from './view.schema.ts';

// What the feature is made of besides what needs its options (the hub's companions, the asks and records clients).
export const CompanionsLayer = Layer.mergeAll(
  CompanionsReaderRepository.layer,
  CompanionsSettingsRepository.layer,
  CompanionsViewService.layer,
  CompanionsRequestsService.layer,
  CompanionsCli.layer,
);

// What the companion process runs on its own config (CompanionConfig), its reviews' box and its HTTP service; the hub and
// the other services never load it.
export const CompanionProcessLayer = Layer.mergeAll(
  CompanionsApiService.layer,
  CompanionsMigrationService.layer,
  CompanionsPassService.layer,
  CompanionsProcessService.layer,
  CompanionsWiringService.layer,
);

// The hub's side: the companions' pages and buttons.
export const CompanionsHubLayer = CompanionsHubController.layer;
