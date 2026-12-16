// What the gate reads from cluster.json, normalised once per version: hostnames and emails lowercased, a team name
// that can safely go into a URL, and the decisions every request makes from them.
import { CLOUDFLARE_TEAM } from '@agentlab/core/names';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Rules } from '@agentlab/platform/netbird';

export const GATE = 'gate'; // X-Agentlab-Agent for the gate's own pages
export const NONE = 'none'; // X-Agentlab-Agent with no agent chosen (hub, Coolify)
// X-Agentlab-Site
const SITES: Readonly<Record<string, Place>> = {
  agent: 'domain',
  hub: 'hub',
  coolify: 'coolify',
  hook: 'hook',
  published: 'published',
};

export const HOOKS = ['github', 'linear', 'local'] as const; // what the hook site can name: webhooks, and the hub's relay for agentlab-local
export type Hook = (typeof HOOKS)[number];
export type Place = 'domain' | 'hub' | 'coolify' | 'hook' | 'published' | '';
export type Mode = ClusterJson['auth']['mode'];

export function noneAllowed(): boolean {
  return process.env['GATE_ALLOW_NONE'] === '1';
}

export interface Decision {
  ok: boolean;
  why: string;
  agent: string; // becomes X-Agentlab-Agent
}

// 'Agents.Example.com:443' -> 'agents.example.com'; every host comparison goes through here.
export function hostOf(raw: string | undefined): string {
  const host = (raw ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
  if (host.startsWith('[')) return `${host.split(']')[0] ?? ''}]`;
  const colon = host.lastIndexOf(':');
  return (colon >= 0 ? host.slice(0, colon) : host).replace(/\.+$/, '');
}

export function portOf(rawHost: string | undefined, forwardedPort: string | undefined): string {
  const port = (forwardedPort ?? '').split(',')[0]?.trim() ?? '';
  if (port) return port;
  const host = (rawHost ?? '').split(',')[0]?.trim() ?? '';
  const tail = host.slice(host.lastIndexOf(']') + 1);
  const colon = tail.lastIndexOf(':');
  return colon >= 0 ? tail.slice(colon + 1) : '';
}

function email(value: string): string {
  return value.trim().toLowerCase();
}

export interface GateAgent {
  id: string;
  owner: string;
  upstream: string;
}

// NetBird, as the gate asks it: where the API is, and who counts as whom (the identity rules of @agentlab/platform/netbird).
export interface NetbirdView {
  readonly managementUrl: string;
  readonly rules: Rules;
}

export class Config {
  readonly mode: Mode;
  readonly netbird: NetbirdView;
  readonly team: string;
  readonly audience: string;
  readonly https: boolean;
  readonly hubPort: string;
  readonly admins: ReadonlySet<string>;
  readonly agents: ReadonlyMap<string, GateAgent>;
  readonly domain: string;
  readonly hubDomain: string;
  readonly coolifyDomain: string;
  readonly hooksDomain: string; // '' keeps webhooks off
  readonly publishViaGate: boolean; // off keeps the published port's apps trusting their bind address
  readonly publishedOwner: string; // the person the published port serves: the first agent's owner
  readonly name: string;

  constructor(raw: ClusterJson) {
    const cf = raw.auth.cloudflare;
    const team = email(cf.team);
    this.mode = raw.auth.mode;
    this.team = CLOUDFLARE_TEAM.test(team) ? team : '';
    this.audience = cf.audience.trim();
    this.https = this.mode === 'cloudflare-access' && cf.https;
    this.hubPort = String(raw.auth.hub_port || 8443);
    this.admins = new Set(raw.auth.admins.map(email).filter(Boolean));
    const agents = raw.agents
      .filter((a) => a.id)
      .map((a) => ({ id: a.id, owner: email(a.owner), upstream: a.upstream }));
    this.netbird = {
      managementUrl: raw.auth.netbird.management_url,
      rules: {
        people: new Set([...agents.map((a) => a.owner), ...this.admins]),
        admins: this.admins,
        pins: Object.fromEntries(Object.entries(raw.auth.netbird.users).map(([k, v]) => [email(k), v])),
        usersGroup: raw.auth.netbird.users_group,
        adminsGroup: raw.auth.netbird.admins_group,
      },
    };
    this.publishedOwner = agents[0]?.owner ?? '';
    this.agents = new Map(agents.sort((a, b) => (a.id < b.id ? -1 : 1)).map((a) => [a.id, a]));
    this.domain = hostOf(raw.domain);
    this.hubDomain = hostOf(raw.hub_domain);
    this.coolifyDomain = hostOf(raw.coolify_domain);
    this.hooksDomain = hostOf(raw.hooks_domain);
    this.publishViaGate = raw.publish_via_gate;
    this.name = raw.name || 'agentlab';
  }

  // Cookies are Secure except where the connection is plain http: auth.mode none (loopback) and NetBird (the tunnel).
  secure(): string {
    return this.mode === 'none' || this.mode === 'netbird' ? '' : '; Secure';
  }

  hubUrl(): string {
    const scheme = this.mode === 'netbird' ? 'http' : 'https';
    if ((this.mode === 'tailscale' || this.mode === 'netbird') && (!this.hubDomain || this.hubDomain === this.domain)) {
      return `${scheme}://${this.domain}:${this.hubPort}`;
    }
    return `${scheme}://${this.hubDomain || this.domain}`;
  }

  // Where an agent's Accounts app is reached.
  upstream(id: string): string {
    return this.agents.get(id)?.upstream || `http://agent-${id}`;
  }

  owned(who: string): string[] {
    return [...this.agents.values()].filter((a) => a.owner === who).map((a) => a.id);
  }

  mayOpen(who: string, admin: boolean): string[] {
    return admin ? [...this.agents.keys()] : this.owned(who);
  }

  // The agentlab_view cookie's agent if you may open it, else your only agent, else '' (the picker).
  chosen(who: string, view: string, admin: boolean): string {
    if (view && this.mayOpen(who, admin).includes(view)) return view;
    const own = this.owned(who);
    return own.length === 1 ? (own[0] ?? '') : '';
  }

  // X-Agentlab-Site wins over host and port, but the host must still be one of ours (the published port's requests
  // come to an address, not a name, and count only while publishViaGate is on).
  where(rawHost: string | undefined, port: string, site?: string): Place {
    const place = SITES[site?.trim().toLowerCase() ?? ''] ?? '';
    if (place === 'published') return this.publishViaGate && this.publishedOwner ? 'published' : '';
    const host = hostOf(rawHost);
    const names = new Set([this.domain, this.hubDomain, this.coolifyDomain, this.hooksDomain].filter(Boolean));
    if (!host || !names.has(host)) return '';
    if (site !== undefined) {
      if (place === 'coolify') return this.coolifyDomain ? 'coolify' : '';
      return (place === 'hook') === (host === this.hooksDomain) ? place : ''; // the hook site and its host go together
    }
    if ((this.mode === 'tailscale' || this.mode === 'netbird') && host === this.domain && port === this.hubPort) {
      return 'hub';
    }
    if (host === this.hubDomain) return 'hub';
    if (host === this.coolifyDomain) return 'coolify';
    return host === this.domain ? 'domain' : '';
  }

  decide(place: Place, who: string, view: string, admin: boolean): Decision {
    if (place === 'hub' || place === 'published') {
      const ok = admin || this.owned(who).length > 0;
      return { ok, why: ok ? place : 'no agent', agent: this.chosen(who, view, admin) || NONE };
    }
    if (place === 'coolify') return { ok: admin, why: admin ? 'admin' : 'admins only', agent: NONE };
    if (place === 'domain') return { ok: true, why: 'domain', agent: this.chosen(who, view, admin) || GATE };
    return { ok: false, why: 'unknown host or site', agent: NONE };
  }
}
