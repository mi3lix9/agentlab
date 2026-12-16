// Where people reach this agent's tools: through the edge on the agent's domain, or on host ports when published.
import { hostOfHeader } from '@agentlab/core/names';
import type { AgentEnv } from '@/core/utils/agent-env.ts';

const PATHS = {
  t3: '',
  accounts: '/_agentlab/accounts',
  browser: '/_agentlab/browser',
  terminal: '/_agentlab/terminal',
} as const;

export type App = keyof typeof PATHS | 'hub';

// The host port app is published on, or ''.
export function published(env: AgentEnv, app: App): string {
  let port = '';
  if (app === 'hub') port = env.publishedHub;
  else {
    for (const pair of env.published.split(',').filter(Boolean)) {
      const [k = '', v = ''] = pair.split('=', 2);
      if (k.trim() === app) port = v.trim();
    }
  }
  return /^\d+$/.test(port) ? port : '';
}

// The address people reach app at (via the edge, or a published port); '' if unknown.
export function publicUrl(env: AgentEnv, app: App, host = '', proto = 'https'): string {
  const port = published(env, app);
  const name = hostOfHeader(host);
  if (port && name) return `http://${name}:${port}${app === 'terminal' ? PATHS.terminal : ''}`;
  if (app === 'hub') return env.hubDomain ? `${env.scheme}://${env.hubDomain}` : '';
  const domain = env.domain || host;
  if (!domain) return '';
  const where = env.domain
    ? `${env.scheme}://${env.domain}${env.agentsPort ? `:${env.agentsPort}` : ''}`
    : `${proto}://${domain}`;
  return `${where}${PATHS[app]}`;
}
