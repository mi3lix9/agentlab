// The hub's relay as an address: the one the person gives, and the connector address the agent uses.
import { mcpPath } from '@agentlab/core/local-rules';
import type { Config } from '@/core/utils/config.ts';

// a relay address given by hand: https only (http only for a hub on this computer), no path
export function relayOrigin(given: string): string | undefined {
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(given) ? given : `https://${given}`);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

// The connector address the agent uses: the hub's, never the tunnel's.
export const connectorAddress = (c: Config): string => `${c.hub}${mcpPath(c.id)}`;
