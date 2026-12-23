// What the Cloudflare One client needs to re-authenticate: the team domain and the sign-in hosts in the device profiles'
// Include lists, and which login method people use.
import { privateNetwork, type Cluster } from '@/core/config.ts';
import { Failed, isObject, type Json } from '@/core/util.ts';
import { hostOf, obj, objs, pyRepr, s } from './json.ts';
import { frontendCidrs, FRONTEND_ENTRY, ownCidr } from './names.ts';
import { parseNetwork, within } from './net.ts';

export const REAUTH = 'agentlab: client re-authentication'; // the description of Include entries setup adds

// General sign-in hosts: in a split tunnel, every sign-in with that provider on the device goes through the client.
const SIGN_IN: Record<string, string> = {
  'accounts.google.com': 'Google',
  'login.microsoftonline.com': 'Microsoft',
  'github.com': 'GitHub',
};

export interface ReauthGap {
  profile: string; // the device profile, as shown to people
  path: string; // its Include list's API path
  have: Json[]; // its Include list now
  missing: string[]; // hosts it lacks, which setup adds
  drop: string[]; // IdP hosts agentlab added while tunnel_idp is off, which setup removes
  removed: string[]; // IdP hosts agentlab added that a person removed since: not added back unless asked
  idps: string[]; // IdP hosts agentlab keeps in it after setup (tunnel_idp on), recorded in idpStatePath
  signIn: string[]; // general sign-in hosts in it while tunnel_idp is off, whoever added them
}

// A device profile as the API lists it: its name for people, its Include list's path and the profile itself.
export type Profile = [name: string, path: string, profile: Json];

// Identity provider ids people may use: the pinned login_method, else the account's only one, else [] (all).
export function loginMethods(cfg: Cluster, providers: Json[]): string[] {
  const wanted = cfg.cloudflare.login_method;
  if (wanted) {
    const match = providers
      .filter((i) => s(i['name']).trim().toLowerCase() === wanted.trim().toLowerCase())
      .map((i) => s(i['id']));
    if (!match.length) {
      const names = providers.map((i) => pyRepr(i['name'] ?? null)).join(', ') || 'none';
      throw new Failed(`[auth.cloudflare] login_method '${wanted}' is not a login method of this account (${names})`);
    }
    return match.slice(0, 1);
  }
  const only = providers[0];
  return providers.length === 1 && only?.['id'] ? [s(only['id'])] : [];
}

export function idpHosts(cfg: Cluster, providers: Json[]): string[] {
  const methods = loginMethods(cfg, providers);
  const ids = methods.length ? methods : providers.map((p) => s(p['id']));
  const hosts: string[] = [];
  for (const p of providers) {
    if (!ids.includes(s(p['id']))) continue;
    const conf = obj(p['config']);
    const kind = s(p['type']);
    const url = s(conf['auth_url']) || s(conf['sso_target_url']);
    const known: Record<string, string> = {
      google: 'accounts.google.com',
      'google-apps': 'accounts.google.com',
      azureAD: 'login.microsoftonline.com',
      github: 'github.com',
      okta: hostOf(s(conf['okta_account'])),
    };
    const host = known[kind] || hostOf(url);
    if (host) hosts.push(host);
  }
  return [...new Set(hosts)];
}

export function signInProvider(host: string): string {
  return SIGN_IN[host] ?? (/\.okta(preview)?\.com$/.test(host) ? 'Okta' : '');
}

export function routedThrough(host: string): string {
  const provider = signInProvider(host);
  return provider ? `every ${provider} sign-in` : `every sign-in through ${host}`;
}

// The recorded IdP hosts by Include list path, as the state file holds them (anything else is empty).
export function recordedIdps(v: unknown): Record<string, string[]> {
  if (!isObject(v)) return {};
  return Object.fromEntries(
    Object.entries(v).map(([k, hosts]) => [k, Array.isArray(hosts) ? hosts.filter((h) => typeof h === 'string') : []]),
  );
}

// Every Include-mode profile and what re-authentication needs in it: the team domain, plus the IdP hosts only when
// tunnel_idp is on.
export function reauthGaps(
  cfg: Cluster,
  org: Json,
  idpAll: string[],
  profiles: Profile[],
  recorded: Record<string, string[]>,
  readdIdp: boolean,
): ReauthGap[] {
  const team = s(org['auth_domain']) || `${cfg.auth.cloudflare.team}.cloudflareaccess.com`;
  const tunnelIdp = cfg.cloudflare.tunnel_idp;
  const idp = idpAll.filter((h) => h !== team);
  const gaps: ReauthGap[] = [];
  for (const [profile, path, prof] of profiles) {
    const have = objs(prof['include']);
    if (!have.length || (Array.isArray(prof['exclude']) && (prof['exclude'] as unknown[]).length)) continue;
    const hosts = have.map((e) => s(e['host']));
    const ours = have.filter((e) => e['description'] === REAUTH && s(e['host']) !== team).map((e) => s(e['host']));
    const missing = hosts.includes(team) ? [] : [team];
    const gap: ReauthGap = { profile, path, have, missing, drop: [], removed: [], idps: [], signIn: [] };
    if (tunnelIdp) {
      for (const h of idp) {
        if (hosts.includes(h)) {
          if (ours.includes(h)) gap.idps.push(h);
        } else if (recorded[path]?.includes(h) && !readdIdp) {
          gap.removed.push(h);
          gap.idps.push(h);
        } else {
          missing.push(h);
          gap.idps.push(h);
        }
      }
    } else {
      gap.drop = ours;
      gap.signIn = hosts.filter((h) => h !== team && (signInProvider(h) || idp.includes(h)));
    }
    gaps.push(gap);
  }
  return gaps;
}

// Whether the client needs re-authentication help at all: the private network, or a device check on the policy.
export function needsReauth(cfg: Cluster): boolean {
  return privateNetwork(cfg) || cfg.auth.cloudflare.require_warp;
}

export interface FrontendGap {
  profile: string; // the device profile, as shown to people
  path: string; // its Include list's API path
  have: Json[]; // its Include list now
  add: string[]; // an Include-mode profile's addresses the client does not route: setup adds each
  drop: string[]; // agentlab's own entries for addresses the cluster does not serve any more: setup removes them
  excluded: string[]; // an Exclude-mode profile's entries that keep these addresses out of the client (never edited)
}

// Agentlab's entry for one of the T3 desktop's addresses, with its description.
export const ownEntry = (e: Json): boolean => ownCidr(e['address']) && e['description'] === FRONTEND_ENTRY;

// What the T3 desktop's two addresses need in each device profile: Include mode lists them (a wider entry of anyone's
// counts), Exclude mode must not exclude them. Only agentlab's own entries are ever removed.
export function frontendGaps(cfg: Cluster, profiles: Profile[]): FrontendGap[] {
  const wanted = frontendCidrs(cfg);
  const covered = (cidr: string, e: Json): boolean => {
    const [edge, net] = [parseNetwork(cidr), parseNetwork(s(e['address']))];
    return Boolean(edge && net && within(edge, net));
  };
  const gaps: FrontendGap[] = [];
  for (const [profile, path, prof] of profiles) {
    const have = objs(prof['include']);
    const excludes = objs(prof['exclude']);
    const gap: FrontendGap = { profile, path, have, add: [], drop: [], excluded: [] };
    if (excludes.length) {
      gap.excluded = [
        ...new Set(excludes.filter((e) => wanted.some((cidr) => covered(cidr, e))).map((e) => s(e['address']))),
      ];
    } else if (have.length) {
      gap.add = wanted.filter((cidr) => !have.some((e) => covered(cidr, e)));
      gap.drop = have.filter((e) => ownEntry(e) && !wanted.includes(s(e['address']))).map((e) => s(e['address']));
    }
    if (gap.add.length || gap.drop.length || gap.excluded.length) gaps.push(gap);
  }
  return gaps;
}
