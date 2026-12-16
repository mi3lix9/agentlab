import { fetched } from '@agentlab/platform/io/http';

// The hub's reads for the overlay, made from here (the frontend server) so the desktop's page asks its own origin and
// never fetches across origins (Chromium's private-network rules block that from t3code://app to a tailnet address).
// Never more open than the hub: the hub is asked on the same footing the caller has there, and nothing else.
export interface HubRead {
  // where the hub is asked: its own address on the container network (edge) or its published listener (published)
  readonly url: string;
  // `forward`: the gate's identity headers on the request go to the hub, which checks the gate's proof of them (edge);
  // `none`: none do, and the hub's published listener takes the caller as the port's one person (published)
  readonly identity: 'forward' | 'none';
  readonly timeoutMs?: number;
}

export type HubAnswer =
  { ok: true; status: number; type: string; body: Uint8Array } | { ok: false; status: 502 | 504; why: string };

const IDENTITY_HEADERS = ['x-agentlab-user', 'x-agentlab-admin', 'x-agentlab-agent', 'x-agentlab-proof'];
export const HUB_TIMEOUT_MS = 6_000; // under the overlay's own wait, so it hears why instead of timing out
const MAX_ANSWER = 1024 * 1024;

export function identityHeaders(read: HubRead, from: Headers): Record<string, string> {
  if (read.identity === 'none') return {};
  const out: Record<string, string> = {};
  for (const name of IDENTITY_HEADERS) {
    const value = from.get(name);
    if (value !== null) out[name] = value;
  }
  return out;
}

// One GET of a hub path; its status and body as the hub gave them, or why it gave none.
export async function readHub(read: HubRead, target: string, from: Headers): Promise<HubAnswer> {
  try {
    const response = await fetched(`${read.url}${target}`, {
      method: 'GET',
      redirect: 'manual',
      headers: { ...identityHeaders(read, from), 'accept-encoding': 'identity' },
      signal: AbortSignal.timeout(read.timeoutMs ?? HUB_TIMEOUT_MS),
    });
    const body = new Uint8Array(await response.arrayBuffer());
    if (body.length > MAX_ANSWER) return { ok: false, status: 502, why: 'the hub answered with too much' };
    return {
      ok: true,
      status: response.status,
      type: response.headers.get('content-type') ?? 'application/json',
      body,
    };
  } catch (error) {
    return error instanceof DOMException && error.name === 'TimeoutError'
      ? { ok: false, status: 504, why: 'the hub did not answer in time' }
      : { ok: false, status: 502, why: 'the hub is not reachable from the frontend server' };
  }
}
