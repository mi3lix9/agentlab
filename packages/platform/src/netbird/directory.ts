// NetBird's management API as agentlab reads it: every peer (with its address, owner and groups) and every user, so a
// request's source address can be traced to the person behind it. The token is the caller's (a file, never logged).
import { isIP } from 'node:net';
import { z } from 'zod';

const Group = z.looseObject({ id: z.string().default(''), name: z.string().default('') });

const Peer = z.looseObject({
  id: z.string().default(''),
  name: z.string().default(''),
  hostname: z.string().default(''),
  dns_label: z.string().default(''),
  ip: z.string().default(''),
  ipv6: z.string().default(''),
  user_id: z.string().default(''),
  connected: z.boolean().default(false),
  login_expired: z.boolean().default(false),
  approval_required: z.boolean().default(false),
  groups: z.array(Group).default([]),
});

const User = z.looseObject({
  id: z.string(),
  email: z.string().default(''),
  name: z.string().default(''),
  role: z.string().default(''),
  status: z.string().default(''),
  is_blocked: z.boolean().default(false),
  pending_approval: z.boolean().default(false),
  is_service_user: z.boolean().default(false),
});

export interface NetbirdPeer {
  id: string;
  name: string;
  dnsLabel: string; // the peer's name on the network's DNS domain, e.g. "box.netbird.cloud"
  addresses: string[];
  userId: string; // '' for a peer a setup key enrolled: it has no person
  connected: boolean;
  loginExpired: boolean;
  approvalRequired: boolean;
  groups: string[]; // names
}

export interface NetbirdUser {
  id: string;
  email: string;
  name: string;
  role: string;
  usable: boolean; // active: not blocked, not waiting for approval, not invited only
  service: boolean;
}

// One read of the management API: peers by address, users by id.
export interface Directory {
  readonly at: number; // ms since the epoch
  readonly peers: ReadonlyMap<string, NetbirdPeer>; // by every address (normalized)
  readonly users: ReadonlyMap<string, NetbirdUser>;
}

export type Fetcher = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<Response>;

export class NetbirdApiError extends Error {
  readonly status: number; // the HTTP status, 0 when there was none

  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

const TIMEOUT_MS = 5000;

// An address as the directory keys it: IPv4-mapped IPv6 as IPv4, IPv6 lowercase, no zone or brackets; '' if it is none.
export function normalizeAddress(raw: string): string {
  let text = raw
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  text = text.split('%')[0] ?? '';
  if (text.startsWith('::ffff:') && isIP(text.slice(7)) === 4) text = text.slice(7);
  return isIP(text) ? text : '';
}

// The address of the peer the connection came from: the last X-Forwarded-For entry, the one the edge itself added
// (anything before it is what the client claimed).
export function lastForwarded(header: string | undefined): string {
  const parts = (header ?? '').split(',');
  return normalizeAddress(parts.at(-1) ?? '');
}

export function toDirectory(peers: unknown, users: unknown, at: number): Directory {
  const parsedPeers = z.array(Peer).parse(peers);
  const parsedUsers = z.array(User).parse(users);
  const byAddress = new Map<string, NetbirdPeer>();
  for (const p of parsedPeers) {
    const peer: NetbirdPeer = {
      id: p.id,
      name: p.name || p.hostname,
      dnsLabel: p.dns_label,
      addresses: [p.ip, p.ipv6].map(normalizeAddress).filter(Boolean),
      userId: p.user_id,
      connected: p.connected,
      loginExpired: p.login_expired,
      approvalRequired: p.approval_required,
      groups: p.groups.map((g) => g.name).filter(Boolean),
    };
    for (const address of peer.addresses) byAddress.set(address, peer);
  }
  const byId = new Map<string, NetbirdUser>();
  for (const u of parsedUsers) {
    byId.set(u.id, {
      id: u.id,
      email: u.email.trim().toLowerCase(),
      name: u.name,
      role: u.role,
      usable: !u.is_blocked && !u.pending_approval && (u.status === '' || u.status === 'active'),
      service: u.is_service_user,
    });
  }
  return { at, peers: byAddress, users: byId };
}

async function getJson(base: string, path: string, token: string, fetcher: Fetcher): Promise<unknown> {
  const url = `${base.replace(/\/+$/, '')}${path}`;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetcher(url, { headers: { Authorization: `Token ${token}`, Accept: 'application/json' }, signal });
  } catch (cause) {
    // the token is in the headers, never in the message
    throw new NetbirdApiError(`cannot reach ${base}: ${cause instanceof Error ? cause.name : 'failed'}`);
  }
  if (!response.ok) throw new NetbirdApiError(`${path} answered ${response.status}`, response.status);
  try {
    return await response.json();
  } catch {
    throw new NetbirdApiError(`${path} did not answer JSON`);
  }
}

// Reads every peer and user; throws NetbirdApiError (unreachable, refused token, a body that is not the API's).
export async function readDirectory(
  base: string,
  token: string,
  fetcher: Fetcher = fetch,
  now: () => number = Date.now,
): Promise<Directory> {
  if (!token) throw new NetbirdApiError('no NetBird token');
  const [peers, users] = await Promise.all([
    getJson(base, '/api/peers', token, fetcher),
    getJson(base, '/api/users', token, fetcher),
  ]);
  try {
    return toDirectory(peers, users, now());
  } catch {
    throw new NetbirdApiError('the NetBird API answered something that is not peers and users');
  }
}

const Rule = z.looseObject({
  enabled: z.boolean().default(true),
  action: z.string().default('accept'),
  protocol: z.string().default('all'),
  ports: z.array(z.string()).default([]),
  port_ranges: z.array(z.unknown()).default([]),
  sources: z.array(Group).nullish(),
  destinations: z.array(Group).nullish(),
  destinationResource: z.unknown().optional(),
});
const PolicyBody = z.looseObject({
  name: z.string().default(''),
  enabled: z.boolean().default(true),
  rules: z.array(Rule).default([]),
});

export interface ExposedBy {
  policy: string;
  from: string[]; // source group names
  ports: string; // 'all ports' or what the rule names
}

// The access policies that reach a peer in `groups` from the group "All" or from a group holding every peer, or on
// every port: what `agentctl doctor` warns about, since the hub is meant for named groups and named ports.
export async function readExposure(
  base: string,
  token: string,
  peerGroups: readonly string[],
  fetcher: Fetcher = fetch,
): Promise<ExposedBy[]> {
  const body = await getJson(base, '/api/policies', token, fetcher);
  let policies: z.infer<typeof PolicyBody>[];
  try {
    policies = z.array(PolicyBody).parse(body);
  } catch {
    throw new NetbirdApiError('the NetBird API answered something that is not policies');
  }
  const mine = new Set(peerGroups);
  const found: ExposedBy[] = [];
  for (const policy of policies) {
    if (!policy.enabled) continue;
    for (const rule of policy.rules) {
      if (!rule.enabled || rule.action !== 'accept') continue;
      const to = (rule.destinations ?? []).map((g) => g.name);
      if (!to.some((g) => mine.has(g))) continue;
      const from = (rule.sources ?? []).map((g) => g.name);
      const everyone = from.includes('All');
      const allPorts = rule.ports.length === 0 && rule.port_ranges.length === 0;
      if (everyone || allPorts) {
        found.push({
          policy: policy.name,
          from: everyone ? ['All'] : from,
          ports: allPorts ? 'all ports' : [...rule.ports, ...rule.port_ranges.map(String)].join(', '),
        });
      }
    }
  }
  return found;
}
