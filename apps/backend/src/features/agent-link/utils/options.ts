import { Context } from 'effect';
import type { LinkOptions } from '../link.client.ts';

// How the service dials: its secrets folder (links/<agent>.key), the address of an agent, what a live link does and
// how long a call waits.
export class AgentLinkOptions extends Context.Service<AgentLinkOptions, LinkOptions>()(
  'agentlab/agent-link/AgentLinkOptions',
) {}
