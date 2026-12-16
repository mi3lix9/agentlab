// What an agent id, a companion name and an email address may be: one rule for agentctl, the host, the hub and the agent.

export const ID = /^[a-z][a-z0-9-]{0,30}[a-z0-9]$|^[a-z]$/; // an agent: its container, network and host names
export const COMPANION_NAME = /^[a-z0-9][a-z0-9-]{0,28}[a-z0-9]$/; // a companion: its folders, container, requests
export const CHANNEL_ID = /^[a-z][a-z0-9-]{1,40}$/; // a chat-app connection of the channels service
export const RESERVED: ReadonlySet<string> = new Set(['edge', 'gate', 'hub', 'coolify', 'core', 'tinyauth']);
export const EMAIL = /^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/; // who signs in; never a '/', as it can name a folder

export const HOST_NAME = /^[a-z0-9][a-z0-9.-]*$/; // a host name as a Host header carries it (dots and a trailing dash pass)
export const MAX_HOST = 253; // the longest host name
export const CLOUDFLARE_TEAM = /^[a-z0-9][a-z0-9-]{0,62}$/; // the <team> of <team>.cloudflareaccess.com; it goes into a URL

export function isHostName(name: string): boolean {
  return name.length <= MAX_HOST && HOST_NAME.test(name);
}

// The bare host name of a Host header ('Box:7102' -> 'box'); '' for anything else, IPv6 included.
export function hostOfHeader(raw = ''): string {
  const host = raw.trim().toLowerCase();
  const colon = host.lastIndexOf(':');
  const name = colon < 0 ? host : host.slice(0, colon);
  return isHostName(name) ? name : '';
}

// The chat apps a companion can live in (the first of a companion's list is its home app): chat-apps.ts.

export function isAgentId(value: string): boolean {
  return ID.test(value) && !RESERVED.has(value);
}

export function isCompanionName(value: string): boolean {
  return COMPANION_NAME.test(value);
}
