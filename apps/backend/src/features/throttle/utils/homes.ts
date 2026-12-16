// Where each agent's spool is, for the broker: homes from cluster.json as it is now (new agents join without a restart).
import { join } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';

// {agent id: home}
export function homes(cfg: Pick<ClusterJson, 'agents'>): Map<string, string> {
  return new Map(cfg.agents.filter((a) => a.path).map((a) => [a.id, join(a.path, 'home')]));
}
