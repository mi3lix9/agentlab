// Before anything is shown, the public address is tried the way the agent will use it: an MCP initialize with the
// token must open a session, and the same request without it must be refused.

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'agentlab-local-check', version: '1' },
  },
});

export interface Initialize {
  headers: Record<string, string>;
  body: string;
}

export function initializeRequest(token: string): Initialize {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers['authorization'] = `Bearer ${token}`;
  return { headers, body: INITIALIZE };
}

// What one try found: it works, it is refused for good, or it may work on the next try.
export type Attempt = { kind: 'ok' } | { kind: 'refused'; why: string } | { kind: 'retry'; why: string };

export const notServer = (status: number): string =>
  status === 401 ? 'the server turned its own token down' : `the address answered ${status}, not an MCP server`;

export const openToAnyone = (status: number): string =>
  `without the token it answered ${status}, not 401: refusing to go on`;

export const silent = (address: string, reason: string): string => `nothing answers at ${address}: ${reason}`;
