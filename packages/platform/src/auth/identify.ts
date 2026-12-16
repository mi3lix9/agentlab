// Who is asking, from the edge's pass 2 headers: X-Agentlab-User is trusted only with the gate's proof. The gate alone
// checks sign-ins; everything behind it checks the proof.
import type { ClusterJson } from '../cluster/index.ts';
import { check } from './proof.ts';
import { LOCAL, viewerOf, type Viewer } from './viewer.ts';

export const SIGNED_IN_MODES: ReadonlySet<string> = new Set(['cloudflare-access', 'tailscale', 'netbird', 'tinyauth']);

export interface Trust {
  key: Uint8Array | undefined; // the gate's session.key; none proves nothing
  publishedOwner: string; // one-person clusters on a host port: no edge, so no identity headers
  allowNone: boolean; // auth.mode "none" answers only when explicitly allowed (local testing)
}

export type Identity = { ok: true; viewer: Viewer } | { ok: false; why: string };

// A request's headers as identify reads them: a header sent twice counts once, the first.
export function headerOf(headers: Readonly<Record<string, string | string[] | undefined>>) {
  return (name: string): string | undefined => {
    const v = headers[name];
    return Array.isArray(v) ? v[0] : v;
  };
}

export function identify(
  cluster: ClusterJson,
  header: (name: string) => string | undefined,
  trust: Trust,
  now?: number,
): Identity {
  const mode = cluster.auth.mode;
  const user = (header('x-agentlab-user') ?? '').trim().toLowerCase();
  const published = trust.publishedOwner.trim().toLowerCase();
  if (!user && published) return { ok: true, viewer: viewerOf(cluster, published, true) };
  if (mode === 'none') {
    if (!trust.allowNone) return { ok: false, why: 'auth.mode is "none" but it is not allowed here' };
    return { ok: true, viewer: user ? viewerOf(cluster, user) : LOCAL };
  }
  if (!SIGNED_IN_MODES.has(mode)) return { ok: false, why: 'sign-in is not configured' };
  if (!user) return { ok: false, why: 'not signed in' };
  const admin = header('x-agentlab-admin') ?? '';
  const agent = header('x-agentlab-agent') ?? '';
  const proof = header('x-agentlab-proof') ?? '';
  if (!trust.key || !check(trust.key, proof, user, admin, agent, now)) {
    return { ok: false, why: 'the sign-in does not match' };
  }
  // the proof covers the admin flag: it is the gate's word (NetBird's admins group makes admins the config doesn't list)
  const viewer = viewerOf(cluster, user, admin === '1' ? true : undefined);
  if (!viewer.admin && viewer.agents.size === 0) return { ok: false, why: `${user} has no agent here` };
  return { ok: true, viewer };
}
