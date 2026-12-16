// The agent-link feature: the WebSocket between the Docket service and each agent's Accounts app, both ends. The
// service dials each agent and serves it Docket's calls (its entry); the agent's end lets that one dial in and serves
// what the service may ask (the Accounts entry).
import { Layer } from 'effect';
import { AgentLinkAgentClient } from './agent.client.ts';
import { AgentLinkCallsService } from './calls.service.ts';
import { AgentLinkController } from './controller.ts';
import { AgentLinkEndpointController } from './endpoint.controller.ts';
import { AgentLinkDialClient } from './link.client.ts';
import { AgentLinkService } from './service.ts';

// What the service's side needs from the process: the Docket base, DocketMcpService, the services of the features it
// serves and AgentLinkOptions; the agent's side needs the Accounts app's AgentCtx.
export const AgentLinkLayer = Layer.mergeAll(
  AgentLinkService.layer,
  AgentLinkController.layer,
  AgentLinkCallsService.layer,
  AgentLinkDialClient.layer,
  AgentLinkAgentClient.layer,
  AgentLinkEndpointController.layer,
);

export { AgentLinkAgentClient, SERVED, type DocketLink, type OnConnect, type ToDocket } from './agent.client.ts';
export { AgentLinkAgentJobs } from './agent.jobs.ts';
export { AgentLinkCallsService } from './calls.service.ts';
export { AgentLinkCompanionsController } from './companions.controller.ts';
export { AgentLinkHandlersService } from './handlers.service.ts';
export { AgentLinkMentionsHostService } from './mentions-host.service.ts';
export { AgentLinkMentionsJobs } from './mentions.jobs.ts';
export { AgentLinkRunsHostService } from './runs-host.service.ts';
export { AgentLinkRunsJobs } from './runs.jobs.ts';
export { AgentLinkController } from './controller.ts';
export { AgentLinkEndpointController } from './endpoint.controller.ts';
export { AgentUnreachable } from './errors.ts';
export { AGENT_CALLS, AgentLinkDialClient, type AgentClient, type LinkOptions } from './link.client.ts';
export { backoffMs, linkMachine, MAX_BACKOFF_MS, type LinkEvent } from './machine.ts';
export { AgentLinkService, type LinksApi } from './service.ts';
export { docketReport } from './utils/defs.ts';
export { AgentLinkOptions } from './utils/options.ts';
