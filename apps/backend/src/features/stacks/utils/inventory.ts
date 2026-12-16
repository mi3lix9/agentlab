// The stacks and containers the hub shows, and the network fixes Compose or Coolify recreations undo: the core
// services joined to every agent's network, each agent kept on its own network alone. (Reading and fixing is
// inventory.service.ts.)
import type { Container } from '@agentlab/core/host';
import { asStringOrNull as str } from '@agentlab/platform/utils/json';
import type { NetworkFixData } from '@/core/host-context.ts';

const PROJECT = 'com.docker.compose.project';
const SERVICE = 'com.docker.compose.service';
const COOLIFY_PROJECT = 'coolify.projectName'; // Coolify's Compose project is the uuid; this label holds the name
const CHECK = 'agentlab.check'; // on the short-lived containers of scripts/check.sh and apps/web/test.sh: never a stack's

export interface Stack {
  id: string; // Compose project name
  uuid: string; // the Coolify service uuid, else ''
  file: string;
}

export function labels(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (text ?? '').split(',')) {
    const at = part.indexOf('=');
    if (at > 0) out[part.slice(0, at)] = part.slice(at + 1);
  }
  return out;
}

// containers.json rows from `docker ps` JSON lines; `extra` is [hub] extra_stacks (Compose or Coolify project names).
export function tag(
  psLines: readonly string[],
  stackList: readonly Stack[],
  extra: readonly string[] = [],
): Container[] {
  const byProject = new Map<string, string>();
  for (const s of stackList) byProject.set(s.id, s.id);
  for (const s of stackList) if (s.uuid) byProject.set(s.uuid, s.id);
  for (const p of extra) byProject.set(p, p);
  const rows: Container[] = [];
  for (const line of psLines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const c = parsed as Record<string, unknown>;
    const name = str(c['Names']) ?? '';
    const lab = labels(str(c['Labels']) ?? '');
    if (CHECK in lab) continue;
    let stack = byProject.get(lab[PROJECT] ?? '') ?? '';
    const coolifyName = lab[COOLIFY_PROJECT];
    if (!stack && coolifyName !== undefined && extra.includes(coolifyName)) stack = coolifyName;
    if (!stack && name.startsWith('coolify')) stack = 'coolify';
    rows.push({
      name,
      service: stack && stack !== 'coolify' ? (lab[SERVICE] ?? name) : name,
      stack,
      state: str(c['State']),
      status: str(c['Status']),
      image: str(c['Image']),
      created: str(c['CreatedAt']),
    });
  }
  return rows;
}

// Networks besides agentlab-<id>: the firewall only knows the agent's address there.
export function extraNetworks(networks: Iterable<string>, agentId: string): string[] {
  return [...networks].filter((n) => n !== `agentlab-${agentId}`).sort();
}

// connect: agentlab-<id> networks a core service is missing; disconnect: networks an agent was added to besides its own
export type NetworkFix = NetworkFixData;

// What Docker says when the network is already as asked: a deploy or another round got there first.
export const ALREADY_JOINED = 'already exists in network';
export const ALREADY_LEFT = 'is not connected to network';
