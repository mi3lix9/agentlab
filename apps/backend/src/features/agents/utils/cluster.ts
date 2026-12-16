// cluster.json as the hub reads it: where an agent's Accounts app is, links to agents, the chat apps of companions, sizes.
import { ADAPTERS, isChatApp, type ChatApp } from '@agentlab/core/chat-apps';
import { sizeOf } from '@agentlab/core/size-rules';
import { agents, agentsUrl, shortened, type ClusterJson } from '@agentlab/platform/cluster';
import { urlQuote as quote } from '@agentlab/platform/utils/quote';
import { KEYS_DIR } from '@agentlab/core/accounts';
import type { ChatAppInfo } from '@agentlab/core/hub';
import { join } from 'node:path';
import { readText } from '@agentlab/platform/files';

export const ACCOUNTS_PORT = 8790;
export const ACCOUNTS = { claude: 'Claude', codex: 'Codex', github: 'GitHub' } as const;

// The chat apps of the channels a companion is attached to, its default channels' first (its home until the owner picks
// one).
export function apps(c: ClusterJson, name: string): ChatApp[] {
  const attached = c.channels.flatMap((ch) =>
    ch.attach.filter((a) => a.companion === name).map((a) => ({ app: ch.app, default: a.default })),
  );
  const ordered = [...attached.filter((a) => a.default), ...attached.filter((a) => !a.default)];
  return [...new Set(ordered.map((a) => a.app))].filter(isChatApp);
}

// Each chat app's name, by id.
export const APPS: Readonly<Record<string, string>> = Object.fromEntries(ADAPTERS.map((a) => [a.id, a.name]));

// The chat apps as the web app names and draws them: the registry's public facts, without id rules, secrets or setup.
export function chatApps(): { apps: ChatAppInfo[] } {
  return {
    apps: ADAPTERS.map(({ id, name, icon, words, markup, pairing, byNumber, workspace, requestsChannel }) => ({
      id,
      name,
      icon,
      words: { ...words },
      markup,
      pairing,
      byNumber,
      workspace,
      requestsChannel,
    })),
  };
}

export function app(c: ClusterJson, name: string): ChatApp {
  return apps(c, name)[0] ?? 'slack';
}

// Tests point agentsDir at <folder>/<id>; otherwise each agent's own path (only its companion folder is mounted).
export function agentDir(c: ClusterJson, agentsDir: string, agentId: string): string {
  if (agentsDir) return join(agentsDir, agentId);
  return agents(c).get(agentId)?.path || join('/nonexistent', agentId);
}

export function accountsUrl(c: ClusterJson, agentUrl: string, agentId: string): string {
  if (agentUrl) return agentUrl.replaceAll('{id}', agentId);
  const upstream = agents(c).get(agentId)?.upstream || `http://agent-${agentId}`;
  return `${upstream}:${ACCOUNTS_PORT}`;
}

// The key the hub calls an agent's Accounts app with (agentctl's); '' when it has none yet.
export function accountsKey(secrets: string, agentId: string): string {
  if (!/^[\w-]+$/.test(agentId)) return '';
  return (readText(join(secrets, KEYS_DIR, `${agentId}.key`)) ?? '').trim();
}

// Opens `path` (on the cluster domain) as the agent, through the gate's view switch.
export function link(c: ClusterJson, agentId: string, path = '/'): string {
  return `${agentsUrl(c)}/_agentlab/view/${quote(agentId, '')}?next=${quote(path, '/')}`;
}

export interface Links {
  chat: string;
  accounts: string;
  terminal: string;
  files: string;
  browser: string;
}

export function links(c: ClusterJson, agentId: string, host: string): Links {
  const out: Links = {
    chat: link(c, agentId, '/'),
    accounts: link(c, agentId, '/_agentlab/accounts/'),
    terminal: link(c, agentId, '/_agentlab/terminal/'),
    files: link(c, agentId, '/_agentlab/files/'),
    browser: link(c, agentId, '/_agentlab/accounts/browser'),
  };
  const ports = agents(c).get(agentId)?.publish ?? {};
  if (host) {
    const direct = {
      chat: ['t3', '/'],
      terminal: ['terminal', '/_agentlab/terminal/'],
      files: ['files', '/_agentlab/files/'],
      browser: ['browser', '/vnc.html?autoconnect=1&resize=remote'],
    } as const;
    const name = shortened(c, host);
    for (const [key, [tool, path]] of Object.entries(direct) as [keyof typeof direct, readonly [string, string]][]) {
      const port = ports[tool];
      if (port !== undefined) out[key] = `http://${name}:${port}${path}`;
    }
    if (Object.keys(ports).length) out.accounts = `/agents/${quote(agentId, '')}/accounts`;
  }
  return out;
}

// Does an agent or the hub publish ports on the network (which skip the gate)?
export function anyPublished(c: ClusterJson): boolean {
  return c.agents.some((a) => Object.keys(a.publish).length > 0) || Boolean(c.hub.publish);
}

// The one person a setup with published ports is for, else '' (agentctl enforces one person then).
export function fixedOwner(c: ClusterJson): string {
  const people = [...new Set(c.agents.map((a) => a.owner).filter(Boolean))].sort();
  return anyPublished(c) && people.length === 1 ? (people[0] ?? '') : '';
}

// Memory for all agents together (agentlab.slice MemoryMax).
export function poolMb(c: ClusterJson): number {
  return Math.trunc((sizeOf(c.limits.total_memory) ?? 0) / 2 ** 20);
}
