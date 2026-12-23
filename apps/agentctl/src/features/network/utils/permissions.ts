// What the Cloudflare API token may do: the permissions agentlab needs per area, and what a refusal tells.
import { privateNetwork, type Cluster } from '@/core/config.ts';
import { Needs } from '@/core/util.ts';
import type { ApiError } from '@/features/network/errors.ts';
import type { PermissionKey } from './types.ts';

// Token permissions per area, named as the dashboard's token page shows them.
export const PERMISSIONS: Record<PermissionKey, string> = {
  tunnels: 'Account · Cloudflare One Connector: cloudflared → Edit',
  access: 'Account · Access: Apps and Policies → Edit (newer dashboards: Access: Apps → Edit, Access: Policies → Edit)',
  idps: 'Account · Access: Identity Providers → Read',
  org: 'Account · Access: Organizations → Edit (sets the client session duration only while it has none)',
  dns: 'Zone · DNS → Edit on the zone',
  routes: 'Account · Cloudflare One Networks → Edit (older dashboards: Cloudflare Tunnel → Edit)',
  devices: 'Account · Zero Trust → Edit (turns on the Gateway proxy when it is off)',
};

export const ORG_READ_ONLY = ['created_at', 'updated_at'];
export const APP_READ_ONLY = ['id', 'uid', 'aud', 'created_at', 'updated_at'];

export const GATEWAY_PROXY_FIX =
  'agentctl cloudflare setup turns the Gateway proxy on (with "Account · Zero Trust → Edit"); or turn on "Allow ' +
  'Secure Web Gateway to proxy traffic" yourself under Zero Trust → Traffic policies → Traffic settings';
export const CLIENT_SESSION_FIX =
  'the account needs a Cloudflare One Client authentication session duration: agentlab sets it when the token has ' +
  '"Account · Access: Organizations → Edit"; or set it yourself under Zero Trust → Access → Settings (newer ' +
  'dashboards: Access controls → Access settings), e.g. 24h';

export function neededPermissions(cfg: Cluster): PermissionKey[] {
  const keys: PermissionKey[] = ['tunnels', 'dns', 'access', 'idps', 'org'];
  if (privateNetwork(cfg)) keys.push('routes', 'devices');
  else if (cfg.auth.cloudflare.require_warp) keys.push('devices');
  return keys;
}

// A change Cloudflare refused that a person must fix, as Needs with the fix; null for anything else.
export function refused(e: ApiError, what: string): Needs | null {
  const text = e.message;
  // by Cloudflare's message only: 12130 is its code for any invalid request
  if (text.includes('allow_authenticate_via_warp cannot be set')) {
    return new Needs(
      `Cloudflare refused to ${what}: ${CLIENT_SESSION_FIX}. Then run agentctl setup again. (Cloudflare said: ${text})`,
    );
  }
  if (e.status === 401 || e.status === 403) {
    const key = permissionFor(text);
    const add = key ? `add "${PERMISSIONS[key]}" to the token` : 'give the token the permission for it';
    return new Needs(
      `Cloudflare refused to ${what} (HTTP ${e.status}): ${add} in the dashboard (its value stays the same), ` +
        `then run agentctl setup again. (Cloudflare said: ${text})`,
    );
  }
  return null;
}

export function permissionFor(text: string): PermissionKey | '' {
  const areas: [string, PermissionKey][] = [
    ['/zerotrust/routes', 'routes'],
    ['/teamnet/routes', 'routes'],
    ['/cfd_tunnel', 'tunnels'],
    ['/dns_records', 'dns'],
    ['/access/organizations', 'org'],
    ['/identity_providers', 'idps'],
    ['/access/', 'access'],
    ['/devices/', 'devices'],
  ];
  return areas.find(([fragment]) => text.includes(fragment))?.[1] ?? '';
}

// Permission-group name fragments meaning "may change" each area; generous on purpose, so unknown names never block.
export const EDIT_GROUPS: Partial<Record<PermissionKey, string[]>> = {
  tunnels: ['tunnel', 'connector', 'cloudflared'],
  dns: ['dns'],
  access: ['access: apps', 'access: policies', 'access: apps and policies'],
  routes: ['cloudflare one networks', 'networks', 'tunnel', 'zero trust'],
};

// Areas of `keys` the token's permission groups provably do not let it change; [] when its list is unreadable or empty.
export function lackingEdit(groups: string[] | null, keys: PermissionKey[]): PermissionKey[] {
  if (!groups?.length) return [];
  const writes = groups.filter((g) => g.includes('write') || g.includes('edit'));
  return keys.filter((k) => {
    const fragments = EDIT_GROUPS[k];
    return fragments !== undefined && !writes.some((g) => fragments.some((f) => g.includes(f)));
  });
}
