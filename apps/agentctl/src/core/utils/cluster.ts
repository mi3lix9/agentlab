// What a resolved cluster says about itself and where its state files are: no reading, no writing.
import {
  isPrivateNetwork,
  portsOnly as portsOnlyCluster,
  publicCluster,
  type Agent,
  type ClusterConfig,
} from '@agentlab/platform/cluster';
import { isRecord } from '@agentlab/platform/utils/json';
import { join } from 'node:path';
import { Failed } from '@/core/errors.ts';

export type Cluster = ClusterConfig;
export type AgentCfg = Agent;

export const DEFAULT_PATH = process.env['AGENTLAB_CONFIG'] ?? '/etc/agentlab/cluster.toml';
export const DEFAULT_DATA = '/srv/agentlab';

// The host API's unix socket (the watcher makes it again on each start).
export const hostSocket = (cfg: Cluster): string => join(cfg.data, 'hub', 'host.sock');

export function stateFile(data: string): string {
  return join(data, 'state', 'companions.json');
}

export function channelsFile(data: string): string {
  return join(data, 'state', 'channels.json');
}

export function parseToml(text: string, where = 'cluster.toml'): Record<string, unknown> {
  try {
    const raw: unknown = Bun.TOML.parse(text);
    return isRecord(raw) ? raw : {};
  } catch (error) {
    throw new Failed(`${where}: ${(error as Error).message}`);
  }
}

// The data folder a cluster.toml names (the default when it names none).
export function dataOf(raw: Record<string, unknown>): string {
  const section = raw['cluster'];
  const given = isRecord(section) && typeof section['data'] === 'string' ? section['data'] : '';
  return (given || DEFAULT_DATA).replace(/\/+$/, '');
}

export function toJson(cfg: Cluster): string {
  return `${JSON.stringify(publicCluster(cfg), null, 2)}\n`;
}

export function privateNetwork(cfg: Cluster): boolean {
  return isPrivateNetwork(cfg);
}

export function privateHttps(cfg: Cluster): boolean {
  return privateNetwork(cfg) && cfg.auth.cloudflare.https;
}

// One-person setup reached on published ports, not through tailscale serve or the edge's ingress
export function portsOnly(cfg: Cluster): boolean {
  return portsOnlyCluster(cfg);
}

// NetBird ingress with the edge's ports on this machine's NetBird address (not a one-person setup on published ports)
export function netbirdEdge(cfg: Cluster): boolean {
  return cfg.auth.ingress === 'netbird' && Boolean(cfg.auth.netbird.address) && !portsOnlyCluster(cfg);
}

export function agent(cfg: Cluster, agentId: string): AgentCfg {
  const found = cfg.agents.find((a) => a.id === agentId);
  if (!found) throw new Failed(`no agent '${agentId}' in the config (agentctl agent list)`);
  return found;
}

export function agentIp(a: AgentCfg): string {
  return a.subnet.replace('.0/24', '.2');
}

// The File Browser sidecar's fixed address: next to the agent's, below the network's dynamic range (.128/25).
export function filesIp(a: AgentCfg): string {
  return a.subnet.replace('.0/24', '.3');
}

export function gateway(subnet: string): string {
  return subnet.replace('.0/24', '.1');
}
