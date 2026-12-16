// Who is who on a board, from the cluster's agents: an agent's owner and a person's agents, and how an acting person or
// agent is told apart.
import { actorKey, type Actor } from '@agentlab/core/docket-model';
import { emailKey } from '@agentlab/core/person-rules';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Who } from './types.ts';

export function actorOf(who: Who): Actor {
  if (who.kind === 'person') return { kind: 'person', email: who.email };
  return who.companion
    ? { kind: 'agent', agent: who.agent, companion: who.companion }
    : { kind: 'agent', agent: who.agent };
}

export function whoKey(who: Who): string {
  return actorKey(actorOf(who));
}

export function ownerIn(cluster: ClusterJson, agent: string): string | undefined {
  const owner = cluster.agents.find((a) => a.id === agent)?.owner;
  return owner === undefined ? undefined : emailKey(owner);
}

export function assignedTo(issue: { assignee: Actor | null }, agent: string): boolean {
  return issue.assignee?.kind === 'agent' && issue.assignee.agent === agent;
}
