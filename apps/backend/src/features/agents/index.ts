// The agents feature: the cluster's agents as the hub reads them (where each one's Accounts app is, links, the
// viewer's agents), each agent's card made by its Accounts app and kept by the hub, and the hub's agent pages.
import { Layer } from 'effect';
import { AgentsApprovalService, type ApprovalOptions } from './approval.service.ts';
import { AgentsController } from './controller.ts';
import { AgentsHubController } from './hub.controller.ts';
import { AgentsService } from './service.ts';

// The Accounts side: the agent's card (it needs the agent's context and the card's parts).
export const AgentsLayer = Layer.mergeAll(AgentsService.layer, AgentsController.layer);

// The hub's side: the agents' routes, with the hub's approval of the owner's acts on a watch.
export const AgentsHubLayer = (approval: ApprovalOptions) =>
  AgentsHubController.layer.pipe(Layer.provide(AgentsApprovalService.layer(approval)));

export { AgentsApprovalService, NO_APPROVAL_KEY, type ApprovalOptions } from './approval.service.ts';
export { AgentsController } from './controller.ts';
export { AgentsClient, ASKS_TIMEOUT, SUMMARY_FRESH, SUMMARY_KEEP, type AgentsApi, type Summary } from './client.ts';
export { AgentsCardService, type Card } from './card.service.ts';
export { AgentsHubController } from './hub.controller.ts';
export { AgentsPagesController } from './pages.controller.ts';
export { AgentsService } from './service.ts';
export {
  ACCOUNTS,
  ACCOUNTS_PORT,
  accountsKey,
  accountsUrl,
  agentDir,
  anyPublished,
  app,
  APPS,
  apps,
  chatApps,
  fixedOwner,
  link,
  links,
  poolMb,
  type Links,
} from './utils/cluster.ts';
export { accountsPage, agent, agentCard, agents, poolMemory, withState } from './utils/screens.ts';
export { summary, type CardParts } from './utils/summary.ts';
export {
  agentStates,
  askingChats,
  chatLink,
  CONVERT_FIELDS,
  converts,
  docketNeeds,
  failedJobs,
  myDisk,
  ownT3Ready,
  ownWatchAsks,
  ownWatches,
  shownCompanions,
} from './utils/view.ts';
