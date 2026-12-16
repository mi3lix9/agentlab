// The watches feature: the owner's PR watches, a pull request followed to production and checked there. The agent's Accounts
// app runs them (WatchesService over runs.db's rows, the steps in utils/engine.ts as jobs, each change through a machine)
// and answers the hub and the agent's `watch` command (WatchesController); a companion carries the notices to the chat the
// watch was asked from and starts one from `watch <PR>` there (utils/chat-command.ts).
import { Layer } from 'effect';
import { WatchesCli } from './cli.ts';
import { WatchesController } from './controller.ts';
import { WatchesFolderService } from './folder.service.ts';
import { WatchesMcpClient } from './mcp.client.ts';
import { WatchesOwnerClient } from './owner.client.ts';
import { WatchesService } from './service.ts';

export {
  watchBatches,
  watchCheckChats,
  watchChecks,
  watchClaims,
  watchApprovals,
  watchHits,
  watchNotices,
  watchReads,
  watchRepos,
  watches,
} from './schema.ts';
export { watchSignins, watchTools } from './schema.ts';
export { type ClaimContext } from './claim.machine.ts';
export { type FixContext } from './fix.machine.ts';
export { type SigninContext } from './signin.machine.ts';
export { type WatchContext } from './watch.machine.ts';
export { WatchesCli } from './cli.ts';
export { WatchesController } from './controller.ts';
export { WatchCommandFailed, WatchStepFailed } from './errors.ts';
export { WatchesFolderService, type WatchFiles } from './folder.service.ts';
export { WatchesMcpClient } from './mcp.client.ts';
export { WatchesOwnerClient } from './owner.client.ts';
export { WatchesRepository, type WaitingNotice, type WatchStore } from './repository.ts';
export { WatchesService, type Started, type StartedMany } from './service.ts';
export * as watchEngine from './utils/engine.ts';
export * as watchChat from './utils/chat-command.ts';
export { type WatchDeps } from './utils/engine.ts';
export { type WatchCalls } from './utils/command.ts';
export { type Pending, type WatchChats } from './utils/chats.ts';
export { WatchesChatsClient } from './chats.client.ts';
export { WatchesHostService } from './host.service.ts';
export { WatchesJobs } from './jobs.ts';
export { McpPool, specOf, type Mcp, type Spec } from './utils/mcp-pool.ts';
export { bullJobs, LOOK, WATCH, WATCH_DEFS } from './utils/watch-jobs.ts';
export { type Ask, type CheckOut, type Claim, type Plan, type RepoConfig, type Shown } from './utils/spec.ts';

export const WatchesLayer = Layer.mergeAll(
  WatchesService.layer,
  WatchesController.layer,
  WatchesCli.layer,
  WatchesFolderService.layer,
  WatchesMcpClient.layer,
  WatchesOwnerClient.layer,
);
