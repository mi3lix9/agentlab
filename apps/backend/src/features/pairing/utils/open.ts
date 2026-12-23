// Opening T3: the path it lands on, the browser pairing and the T3 apps each agent has paired.
import type { Input } from '@agentlab/core';
import type { accounts } from '@agentlab/core/accounts';
import { urlQuote } from '@agentlab/platform/utils/quote';
import { agents, agentsUrl, isHostAgent } from '@agentlab/platform/cluster';
import { link } from '@/features/agents/index.ts';
import { mine, type View } from '@/features/display/index.ts';

const PATH = /^\/(?![/\\])[\w\-.~%/!$&'()*+,;=:@?]*$/; // a path on T3, never another host

export function t3Path(raw: string): string {
  return PATH.test(raw) ? raw : '/';
}

export interface Opened {
  location: string;
  cookies: string[]; // T3's session cookie, when this browser was paired now
}

// The browser asking: its Cookie header, its user agent and its address.
export type Browser = Input<typeof accounts.browserSession>;

export async function openT3(v: View, agentId: string, to: string, browser: Browser): Promise<Opened> {
  const c = v.ctx.cluster;
  const path = t3Path(to);
  const port = agents(c).get(agentId)?.publish['t3'];
  const published = port !== undefined && v.ctx.host !== '';
  // the host the hub was opened at, exactly: the cookie set here is that host's
  const plain = published ? `http://${v.ctx.host}:${port}${path}` : link(c, agentId, path);
  // admins into others' agents are never paired; the host agent's T3 takes no container's calls
  if (!mine(v.ctx, agentId) || isHostAgent(c, agentId)) return { location: plain, cookies: [] };
  if (!published)
    return {
      location: `${agentsUrl(c)}/_agentlab/t3/${urlQuote(agentId, '')}?next=${urlQuote(path, '')}`,
      cookies: [],
    };
  return { location: plain, cookies: await v.services.agents.t3Session(agentId, browser) };
}

// The viewer's own agents with the T3 apps paired to them: where the web app may open a chat in an app first.
export async function t3Apps(
  v: View,
): Promise<{ agents: { agent: string; environment: string; phone: boolean; desktop: boolean }[] }> {
  const ids = [...agents(v.ctx.cluster).keys()].filter((id) => mine(v.ctx, id));
  const rows = await Promise.all(
    ids.map(async (agent) => {
      await v.services.t3.ready([agent]);
      const environment = v.services.t3.environment(agent);
      const devices = environment
        ? await v.services.agents.get(agent, 'devices', {}).then(
            (out) => out.devices,
            () => [],
          )
        : [];
      return {
        agent,
        environment,
        phone: devices.some((d) => d.app === 'phone'),
        desktop: devices.some((d) => d.app === 'desktop'),
      };
    }),
  );
  return { agents: rows.filter((r) => r.environment) };
}
