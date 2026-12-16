// Who a request is for and what they may see: their own agents and companions; admins see everyone's status, but only
// owners see and act inside their agents and companions.
import { emailKey } from '@agentlab/core/person-rules';
import { companionAgent, type ClusterJson } from '../cluster/index.ts';

export interface Viewer {
  readonly email: string;
  readonly admin: boolean;
  readonly agents: ReadonlySet<string>;
}

// Outside a request (the hub's own loops, tests): everything, and the insides of every agent.
export const LOCAL: Viewer = Object.freeze({ email: 'local', admin: true, agents: new Set<string>() });

// Keys only admins see, whatever else they hold.
export const ADMIN_ONLY: ReadonlySet<string> = new Set([
  'page.manage',
  'page.services',
  'page.config',
  'page.secrets',
  'storage.manage',
  'page.cleanup',
  'display',
]);

export function viewerOf(cluster: ClusterJson, email: string | undefined, admin?: boolean): Viewer {
  const who = emailKey(email ?? '');
  const admins = new Set(cluster.auth.admins.map(emailKey));
  const agents = new Set(cluster.agents.filter((a) => emailKey(a.owner) === who).map((a) => a.id));
  return { email: who, admin: admin ?? admins.has(who), agents };
}

export function seesAgent(viewer: Viewer, agentId: string): boolean {
  return viewer.admin || viewer.agents.has(agentId);
}

// Their own agent: an admin sees others' agents, but not what those agents are working on.
export function owns(viewer: Viewer, agentId: string): boolean {
  return viewer.agents.has(agentId) || viewer === LOCAL;
}

export function seesCompanion(cluster: ClusterJson, viewer: Viewer, name: string): boolean {
  const agent = companionAgent(cluster, name);
  return agent !== undefined && seesAgent(viewer, agent);
}

// It works for them: its decisions are theirs (an admin sees others' companions, but doesn't decide for them).
export function ownsCompanion(cluster: ClusterJson, viewer: Viewer, name: string): boolean {
  return owns(viewer, companionAgent(cluster, name) ?? '');
}

export function seesPerson(viewer: Viewer, email: string | undefined): boolean {
  return viewer.admin || emailKey(email ?? '') === viewer.email;
}

// Whether a display key ('page.services', 'agent:<id>', 'own.<id>', 'owncompanion.<id>', 'companion:<id>',
// 'person.<email>') is in scope. A thing is named by its id after a colon; what follows a dot is a part of a page.
export function sees(cluster: ClusterJson, viewer: Viewer, key: string): boolean {
  if (ADMIN_ONLY.has(key)) return viewer.admin;
  if (key.startsWith('agent:')) return seesAgent(viewer, key.slice('agent:'.length));
  if (key.startsWith('companion:')) {
    const id = key.slice('companion:'.length);
    return companionAgent(cluster, id) === undefined || seesCompanion(cluster, viewer, id);
  }
  const dot = key.indexOf('.');
  const kind = dot < 0 ? key : key.slice(0, dot);
  const name = dot < 0 ? '' : key.slice(dot + 1);
  // an agent's or companion's insides (sign-ins, devices, cases, secrets, settings): its owner's alone
  if (kind === 'own' && name) return owns(viewer, name);
  if (kind === 'owncompanion' && name) return ownsCompanion(cluster, viewer, name);
  if (kind === 'person') return seesPerson(viewer, name);
  return true;
}
