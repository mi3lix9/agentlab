// Cloudflare tunnel, DNS and Access setup for network = "private" (default, WARP client only) or "public".
import { PUBLIC_EDGE, wildcards } from '@agentlab/cluster';
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { connect as tcpConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { parseToml, privateHttps, privateNetwork, type Cluster } from './config.ts';
import * as gateway from './gateway.ts';
import { machine, moveTo } from './machine.ts';
import * as render from './render.ts';
import * as tomledit from './tomledit.ts';
import {
  chown,
  clock,
  editKeeping,
  exists,
  Failed,
  isFile,
  isObject,
  isRoot,
  Needs,
  Plan,
  readText,
  say,
  warn,
  writeIfChanged,
  type Json,
  type Sleep,
} from './util.ts';
import { chmodSync } from 'node:fs';

export const API = 'https://api.cloudflare.com/client/v4';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type PermissionKey = 'tunnels' | 'dns' | 'access' | 'idps' | 'org' | 'routes' | 'devices';
export type Severity = 'error' | 'warning' | 'info';
export type Fact = [id: string, ok: boolean, message: string, fix: string, severity: Severity]; // a doctor check
export type IngressState = 'private' | 'public' | '';
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

// A refused Cloudflare call; `status` is the HTTP status (0 when Cloudflare answered 200 with success: false).
export class ApiError extends Failed {
  readonly status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

export const EDGE = 'http://127.0.0.1:8088';

function obj(v: unknown): Json {
  return isObject(v) ? v : {};
}

function objs(v: unknown): Json[] {
  return Array.isArray(v) ? v.filter(isObject) : [];
}

function s(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v);
}

// Python's repr of a list of errors (Cloudflare's), as messages have always shown them.
function pyRepr(v: unknown): string {
  if (v === null || v === undefined) return 'None';
  if (typeof v === 'string') return `'${v}'`;
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) return `[${v.map(pyRepr).join(', ')}]`;
  return `{${Object.entries(v)
    .map(([k, x]) => `'${k}': ${pyRepr(x)}`)
    .join(', ')}}`;
}

export class Api {
  readonly token: string;
  private readonly fetcher: Fetch;

  constructor(token: string, fetcher?: Fetch) {
    this.token = token;
    this.fetcher = fetcher ?? ((url, init) => fetch(url, init));
  }

  // Cloudflare's `result`: an object, a list of them, a string (tunnel token) or null.
  async call(method: Method, path: string, body?: unknown): Promise<unknown> {
    const r = await this.fetcher(API + path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(60_000),
    });
    const text = await r.text();
    if (!r.ok) {
      let errors: unknown = r.statusText;
      try {
        errors = obj(JSON.parse(text))['errors'];
      } catch {
        // the reason phrase stands in
      }
      throw new ApiError(`Cloudflare ${method} ${path}: HTTP ${r.status} ${pyRepr(errors)}`, r.status);
    }
    const reply = obj(JSON.parse(text || '{}'));
    if ('success' in reply && !reply['success'])
      throw new ApiError(`Cloudflare ${method} ${path}: ${pyRepr(reply['errors'])}`);
    return reply['result'] ?? null;
  }

  async list(method: Method, path: string): Promise<Json[]> {
    return objs(await this.call(method, path));
  }

  async object(method: Method, path: string, body?: unknown): Promise<Json> {
    return obj(await this.call(method, path, body));
  }
}

export function hostnames(cfg: Cluster): string[] {
  return render.publicHosts(cfg);
}

export function signedInHosts(cfg: Cluster): string[] {
  return [cfg.domain, cfg.hub_domain, cfg.coolify_domain].filter(Boolean);
}

export function pairHosts(cfg: Cluster): string[] {
  return cfg.agents.map((a) => a.pair_host).filter(Boolean);
}

// The names the people's Access application covers; render.privateNames adds Bark's, routed without Access.
export function privateHosts(cfg: Cluster): string[] {
  return [...signedInHosts(cfg), ...pairHosts(cfg)];
}

export const CALLBACK = '/_agentlab/oidc/callback'; // must match the gate's
export const GATE_FILES: Record<string, string> = {
  client_id: 'oidc-client-id',
  client_secret: 'oidc-client-secret',
  key: 'session.key',
};
export const LIVE = 'https-live';
export const CERT_WAIT = 180;
export const CERT_WARN_DAYS = 14;

// Private HTTPS, rolled out step by step (setup, then apply's finishHttps) and turned off the same way back. It lives
// in Cloudflare and a file, so its state is read from what exists (HttpsFacts); every write that changes one of those
// must be a move HTTPS allows (Setup.httpsMove).
//   off       no sign-in app                         sign_in  the gate's OIDC app exists; Access covers port 80 only
//   port_443  Access covers 443 too                  live     the gate redirects plain HTTP (the https-live marker)
//   broken    a mix no move leads to (443 without the sign-in app, the marker without 443): setup repairs it
export type HttpsState = 'off' | 'sign_in' | 'port_443' | 'live' | 'broken';
export const HTTPS = machine<HttpsState>('https', {
  off: ['sign_in'],
  sign_in: ['port_443', 'off'],
  port_443: ['live', 'sign_in'],
  live: ['port_443'],
  broken: ['off', 'sign_in', 'port_443', 'live'],
});

export interface HttpsFacts {
  sign_in: boolean; // agentlab's OIDC application for the gate
  port_443: boolean; // a port 443 destination in the people's app
  live: boolean; // the https-live marker
}

export function httpsState(f: HttpsFacts): HttpsState {
  if (f.live) return f.port_443 && f.sign_in ? 'live' : 'broken';
  if (f.port_443) return f.sign_in ? 'port_443' : 'broken';
  return f.sign_in ? 'sign_in' : 'off';
}

// finishHttps can't take the next step yet; HTTPS stays as it is and apply carries on.
export class HttpsNotReady extends Failed {}

export interface People {
  aud: string;
  port_443: boolean;
}

function hasPort443(app: Json | undefined): boolean {
  return objs(app?.['destinations']).some((d) => d['port_range'] === '443');
}

export function gateDir(cfg: Cluster): string {
  return `${cfg.data}/${render.GATE_SECRETS_DIR}`;
}

export function gateSecret(cfg: Cluster, name: string): string {
  return (readText(`${gateDir(cfg)}/${GATE_FILES[name] ?? name}`) ?? '').trim();
}

// Write a gate secret readable only by the gate's uid.
export function saveGateSecret(cfg: Cluster, name: string, value: string): boolean {
  const folder = gateDir(cfg);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = `${folder}/${GATE_FILES[name] ?? name}`;
  const changed = writeIfChanged(path, value, 0o400);
  if (isRoot()) {
    for (const [p, mode] of [
      [path, 0o400],
      [folder, 0o500],
    ] as const) {
      chown(p, render.GATE_UID);
      chmodSync(p, mode);
    }
  }
  return changed;
}

// What the edge answers; tests replace these.
export const probes = {
  // [days the edge's certificate for `host` stays valid, ''] when trusted, else [null, why].
  edgeCertificate: (
    host: string,
    address: string = render.EDGE_IP,
    port = 443,
    timeout = 5,
  ): Promise<[number | null, string]> =>
    new Promise((done) => {
      const sock = tlsConnect({ host: address, port, servername: host, timeout: timeout * 1000 }, () => {
        const cert = sock.getPeerCertificate();
        sock.end();
        const until = Date.parse(cert.valid_to);
        if (!cert.valid_to || Number.isNaN(until)) {
          done([null, 'the certificate names no expiry']);
          return;
        }
        done([Math.trunc((until / 1000 - clock.now()) / 86400), '']);
      });
      sock.on('error', (e) => {
        done([null, e.message]);
      });
      sock.on('timeout', () => {
        sock.destroy();
        done([null, 'timed out']);
      });
    }),
  // [true, ''] when plain HTTP for `host` on the edge redirects to https, else [false, what came back].
  edgeRedirect: (host: string, address: string = render.EDGE_IP, port = 80, timeout = 5): Promise<[boolean, string]> =>
    new Promise((done) => {
      const request = `GET / HTTP/1.1\r\nHost: ${host}\r\nAccept: text/html\r\nConnection: close\r\n\r\n`;
      const sock = tcpConnect({ host: address, port, timeout: timeout * 1000 }, () => {
        sock.write(request);
      });
      sock.once('data', (chunk: Buffer) => {
        sock.destroy();
        const head = chunk.toString('latin1');
        const status = head.split(' ').length > 2 ? (head.split(' ')[1] ?? '?') : '?';
        const location =
          head
            .split('\r\n')
            .find((x) => x.toLowerCase().startsWith('location:'))
            ?.slice('location:'.length)
            .trim() ?? '';
        if (['301', '302', '307', '308'].includes(status) && location.startsWith(`https://${host}/`)) done([true, '']);
        else done([false, `HTTP ${status}${location ? ` to ${location}` : ' without a redirect'}`]);
      });
      sock.on('error', (e) => {
        done([false, e.message]);
      });
      sock.on('timeout', () => {
        sock.destroy();
        done([false, 'timed out']);
      });
    }),
};

export function people(cfg: Cluster): string[] {
  return render.people(cfg);
}

export function configured(cfg: Cluster): boolean {
  return isFile(cfg.cloudflare.api_token_file);
}

export async function apiFor(cfg: Cluster, fetcher?: Fetch): Promise<Api> {
  if (!configured(cfg)) {
    throw new Needs(
      'a Cloudflare API token is needed: create one (My Profile → API Tokens → Create Token → Custom) with ' +
        `${neededPermissions(cfg)
          .map((k) => PERMISSIONS[k])
          .join('; ')}, then save it with: agentctl secret set cloudflare-api`,
    );
  }
  const api = new Api(readFileSync(cfg.cloudflare.api_token_file, 'utf8').trim(), fetcher);
  await discover(cfg, api);
  return api;
}

// The zone serving `host`: the longest of its parent names this token can see.
export async function zoneOf(api: Api, host: string): Promise<Json | null> {
  const labels = host.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    const zones = await api.list('GET', `/zones?name=${labels.slice(i).join('.')}`);
    if (zones[0]) return zones[0];
  }
  return null;
}

// Fill in the zone, account and Zero Trust team the config leaves out (in memory only).
export async function discover(cfg: Cluster, api: Api): Promise<void> {
  const cf = cfg.cloudflare;
  if (!cf.zone || !cf.account_id) {
    const zone = await zoneOf(api, cfg.domain);
    if (zone) {
      cf.zone = cf.zone || s(zone['name']);
      cf.account_id = cf.account_id || s(obj(zone['account'])['id']);
    }
  }
  if (!cf.account_id) {
    const accounts = await api.list('GET', '/accounts');
    if (accounts.length !== 1) {
      throw new Failed(
        `${cfg.domain} is in no zone this token can see, and the token reaches ${accounts.length} accounts: ` +
          'give the token DNS access to the zone, or set [cloudflare] account_id',
      );
    }
    cf.account_id = s(accounts[0]?.['id']);
  }
  if (cfg.auth.ingress === 'cloudflared' && !cf.zone) {
    throw new Failed(`no zone this token can see serves ${cfg.domain}: give the token DNS access to it`);
  }
  if (cfg.auth.mode === 'cloudflare-access' && !cfg.auth.cloudflare.team) {
    let org: Json;
    try {
      org = await api.object('GET', `/accounts/${cf.account_id}/access/organizations`);
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) throw error;
      throw new Needs(
        'the token may not read the Zero Trust organization, which tells agentlab your team name: add ' +
          `"${PERMISSIONS.org}" to the token in the dashboard (its value stays the same), or set ` +
          '[auth.cloudflare] team = "<the part before .cloudflareaccess.com>" in cluster.toml',
      );
    }
    const team = s(org['auth_domain']).replace(/\.cloudflareaccess\.com$/, '');
    if (!team)
      throw new Failed('this account has no Zero Trust organization yet: open one.dash.cloudflare.com once to make it');
    cfg.auth.cloudflare.team = team;
  }
}

function sortedJson(v: unknown): string {
  return gateway.sortedJson(v);
}

function rules(policy: Json): string[][] {
  return ['include', 'require'].map((k) => objs(policy[k]).map(sortedJson).sort());
}

function destinations(app: Json): string[] {
  return objs(app['destinations'])
    .map((d) => Object.fromEntries(Object.entries(d).filter(([, v]) => v !== null && v !== undefined && v !== '')))
    .map(sortedJson)
    .sort();
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// Each step reads first and changes only what differs; on a dry run changes are printed, not made.
export class Setup {
  readonly cfg: Cluster;
  readonly api: Api;
  readonly plan: Plan;
  readonly account: string;
  readonly name: string;
  private orgSignIn: boolean | undefined;

  constructor(cfg: Cluster, api: Api, plan: Plan) {
    this.cfg = cfg;
    this.api = api;
    this.plan = plan;
    this.account = cfg.cloudflare.account_id;
    this.name = `agentlab-${cfg.name}`;
  }

  async write(what: string, method: Method, path: string, body?: unknown): Promise<unknown> {
    if (this.plan.dry) {
      await this.plan.do(`${what}: ${method} ${path}`);
      return null;
    }
    let result: unknown;
    try {
      result = await this.api.call(method, path, body);
    } catch (error) {
      if (error instanceof ApiError) throw refused(error, what) ?? error;
      throw error;
    }
    await this.plan.do(what);
    return result;
  }

  async findTunnel(): Promise<string> {
    const found = await this.api.list('GET', `/accounts/${this.account}/cfd_tunnel?name=${this.name}&is_deleted=false`);
    return found[0] ? s(found[0]['id']) : '';
  }

  async tunnel(): Promise<string> {
    const found = await this.findTunnel();
    if (found) return found;
    const made = await this.write(`create tunnel ${this.name}`, 'POST', `/accounts/${this.account}/cfd_tunnel`, {
      name: this.name,
      config_src: 'cloudflare',
    });
    return isObject(made) ? s(made['id']) : '<new tunnel id>';
  }

  async ingress(tunnel: string): Promise<void> {
    const want: Json[] = [
      ...hostnames(this.cfg).map((h) => ({ hostname: h, service: EDGE })),
      { service: 'http_status:404' },
    ];
    const path = `/accounts/${this.account}/cfd_tunnel/${tunnel}/configurations`;
    const current = tunnel.startsWith('<') ? {} : await this.api.object('GET', path);
    const have = objs(obj(current['config'])['ingress']).map((r) =>
      Object.fromEntries(['hostname', 'service'].filter((k) => r[k]).map((k) => [k, r[k]])),
    );
    if (!same(have, want)) {
      await this.write(`set the tunnel to send ${hostnames(this.cfg).join(', ')} to the edge`, 'PUT', path, {
        config: { ingress: want },
      });
    }
  }

  async token(tunnel: string): Promise<void> {
    const path = `${this.cfg.data}/secrets/cloudflare-tunnel.token`;
    if (tunnel.startsWith('<')) {
      await this.plan.do(`save the tunnel token to ${path}`);
      return;
    }
    const token = s(await this.api.call('GET', `/accounts/${this.account}/cfd_tunnel/${tunnel}/token`));
    if (this.plan.dry) {
      if (!isFile(path)) await this.plan.do(`save the tunnel token to ${path}`);
      return;
    }
    if (writeIfChanged(path, token, 0o600))
      await this.plan.do(`saved the tunnel token to ${path} (cloudflared reads it)`);
  }

  async dns(tunnel: string): Promise<void> {
    const zoneName = this.cfg.cloudflare.zone;
    const zones = await this.api.list('GET', `/zones?name=${zoneName}`);
    if (!zones[0]) throw new Failed(`zone ${zoneName} not found for this API token`);
    const zone = s(zones[0]['id']);
    const target = `${tunnel}.cfargotunnel.com`;
    for (const host of hostnames(this.cfg)) {
      const records = await this.api.list('GET', `/zones/${zone}/dns_records?name=${host}`);
      const body = { type: 'CNAME', name: host, content: target, proxied: true, comment: this.name };
      if (records.some((r) => r['type'] === 'CNAME' && r['content'] === target && r['proxied'])) continue;
      const first = records[0];
      if (first) {
        if (records.length > 1 || first['type'] !== 'CNAME') {
          throw new Failed(`${host} already has DNS records that are not this tunnel's CNAME; remove them first`);
        }
        await this.write(`point ${host} at the tunnel`, 'PUT', `/zones/${zone}/dns_records/${s(first['id'])}`, body);
      } else {
        await this.write(`add DNS ${host} -> tunnel`, 'POST', `/zones/${zone}/dns_records`, body);
      }
    }
  }

  async policy(
    name: string,
    decision: 'allow' | 'bypass',
    include: Json[],
    describe: string,
    require: Json[] = [],
  ): Promise<string> {
    const body = { name: this.named(name), decision, include, require };
    const policies = await this.api.list('GET', `/accounts/${this.account}/access/policies`);
    const found = policies.find((p) => p['name'] === body.name);
    if (!found) {
      const made = await this.write(
        `create Access policy ${describe}`,
        'POST',
        `/accounts/${this.account}/access/policies`,
        body,
      );
      return isObject(made) ? s(made['id']) : `<new ${name} policy id>`;
    }
    if (found['decision'] !== decision || !same(rules(found), rules(body))) {
      await this.write(
        `update Access policy ${describe}`,
        'PUT',
        `/accounts/${this.account}/access/policies/${s(found['id'])}`,
        body,
      );
    }
    return s(found['id']);
  }

  async peoplePolicy(): Promise<string> {
    const include: Json[] = people(this.cfg).map((e) => ({ email: { email: e } }));
    const domains: Json[] = this.cfg.auth.allow_domains.map((d) => ({ email_domain: { domain: d } }));
    let describe = `to ${include.length} people${domains.length ? ` and ${domains.length} email domains` : ''}`;
    let require: Json[] = [];
    if (this.cfg.auth.cloudflare.require_warp) {
      require = [{ device_posture: { integration_uid: await this.gatewayCheck() } }];
      describe += ' on the Cloudflare One client';
    }
    return this.policy('', 'allow', [...include, ...domains], describe, require);
  }

  // The account's Gateway device posture check that Access policies require by id; created when missing.
  async gatewayCheck(): Promise<string> {
    let checks: Json[];
    try {
      checks = await this.api.list('GET', `/accounts/${this.account}/devices/posture`);
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) throw error;
      throw new Needs(`the token may not read device posture checks: add "${PERMISSIONS.devices}"`);
    }
    const found = checks.find((c) => c['type'] === 'gateway');
    if (found) return s(found['id']);
    const made = await this.write(
      'create the Gateway device posture check',
      'POST',
      `/accounts/${this.account}/devices/posture`,
      {
        name: 'Gateway',
        type: 'gateway',
        description: `made by ${this.name}`,
      },
    );
    return isObject(made) && made['id'] ? s(made['id']) : '<new gateway check id>';
  }

  async app(
    name: string,
    hosts: string[],
    policy: string,
    idps: string[],
    priv = false,
    dests?: Json[],
  ): Promise<string> {
    const destinationsWanted =
      dests ??
      (priv
        ? hosts.map((h) => ({ type: 'private', hostname: h, port_range: '80' }))
        : hosts.map((h) => ({ type: 'public', uri: h })));
    // Client sign-in per app, unless the account already enables it for all apps (then the flag is refused, #21).
    const warp = (priv || this.cfg.auth.cloudflare.require_warp) && !(await this.accountAllowsClientSignIn());
    const body: Json = {
      name: this.named(name),
      type: 'self_hosted',
      destinations: destinationsWanted,
      session_duration: '24h',
      app_launcher_visible: false,
      policies: [{ id: policy, precedence: 1 }],
      // Empty offers every login method and clears an earlier pin.
      allowed_idps: idps,
      auto_redirect_to_identity: idps.length === 1,
    };
    if (warp) body['allow_authenticate_via_warp'] = true; // left out otherwise: a PUT replaces the rest
    if (!priv) body['domain'] = hosts[0]; // private apps have no public destination to name as `domain`
    const apps = await this.apps();
    const found = apps.find((a) => a['name'] === body['name']);
    if (!name) {
      // the people's app: whether it covers 443 is a step of the HTTPS rollout
      const facts = this.httpsFacts(apps);
      this.httpsMove(facts, { ...facts, port_443: hasPort443(body) });
    }
    if (!found) {
      const made = await this.write(
        `create Access application ${name}: ${hosts.join(', ')}`,
        'POST',
        `/accounts/${this.account}/access/apps`,
        body,
      );
      return s(obj(made)['aud']);
    }
    const havePolicies = objs(found['policies']).map((p) => p['id']);
    const haveIdps = (Array.isArray(found['allowed_idps']) ? (found['allowed_idps'] as unknown[]).map(s) : []).sort();
    if (
      !same(destinations(found), destinations(body)) ||
      !same(havePolicies, [policy]) ||
      !same(haveIdps, [...idps].sort()) ||
      Boolean(found['allow_authenticate_via_warp']) !== warp
    ) {
      await this.write(
        `update Access application ${name}: ${hosts.join(', ')}`,
        'PUT',
        `/accounts/${this.account}/access/apps/${s(found['id'])}`,
        body,
      );
    }
    return s(found['aud']);
  }

  async accountAllowsClientSignIn(): Promise<boolean> {
    if (this.orgSignIn === undefined) {
      let org: Json = {};
      try {
        org = await this.api.object('GET', `/accounts/${this.account}/access/organizations`);
      } catch (error) {
        if (!(error instanceof Failed)) throw error;
      }
      this.orgSignIn = Boolean(org['allow_authenticate_via_warp']);
    }
    return this.orgSignIn;
  }

  // agentlab only touches resources named agentlab-<cluster>[-suffix].
  named(name: string): string {
    return name ? `${this.name} ${name}` : this.name;
  }

  // The people's Access application (public: plus the pair hosts' Bypass app); 443 joins once httpsReady(), or
  // `ready` when the caller already asked.
  async access(signIn = false, ready?: boolean): Promise<People> {
    const providers = await this.api.list('GET', `/accounts/${this.account}/access/identity_providers`);
    const idps = loginMethods(this.cfg, providers);
    const priv = privateNetwork(this.cfg);
    const policy = await this.peoplePolicy();
    if (signIn) await this.signInApp(policy, idps);
    let dests: Json[] | undefined;
    let ports = ['80'];
    if (priv) {
      if (privateHttps(this.cfg) && (ready ?? (await this.httpsReady()))) ports = ['80', '443'];
      dests = signedInHosts(this.cfg).flatMap((h) =>
        ports.map((p) => ({ type: 'private', hostname: h, port_range: p })),
      );
      if (ports.includes('443')) {
        dests.push(...pairHosts(this.cfg).map((h) => ({ type: 'private', hostname: h, port_range: '443' })));
      }
    }
    const aud = await this.app('', signedInHosts(this.cfg), policy, idps, priv, dests);
    if (pairHosts(this.cfg).length && !priv) {
      const bypass = await this.policy('apps', 'bypass', [{ everyone: {} }], 'for the T3 apps (bypass)');
      await this.app('apps', pairHosts(this.cfg), bypass, []);
    }
    return { aud, port_443: ports.includes('443') };
  }

  // The account's Access applications.
  async apps(): Promise<Json[]> {
    return this.api.list('GET', `/accounts/${this.account}/access/apps`);
  }

  async peopleApp(): Promise<Json | undefined> {
    return (await this.apps()).find((a) => a['name'] === this.name);
  }

  // The HTTPS rollout as `apps` (one read of the account's Access applications) and the marker show it.
  httpsFacts(apps: Json[]): HttpsFacts {
    return {
      sign_in: apps.some((a) => a['name'] === this.named('sign-in')),
      port_443: hasPort443(apps.find((a) => a['name'] === this.name)),
      live: exists(`${gateDir(this.cfg)}/${LIVE}`),
    };
  }

  // Refuse a write that would take the rollout somewhere HTTPS doesn't allow (a dry run moves nothing).
  httpsMove(before: HttpsFacts, after: HttpsFacts): void {
    if (!this.plan.dry && httpsState(after) !== httpsState(before))
      moveTo(HTTPS, httpsState(before), httpsState(after));
  }

  // Whether 443 may join the people's app: already joined (never taken back), or every signed-in name has a trusted
  // certificate.
  async httpsReady(): Promise<boolean> {
    if (hasPort443(await this.peopleApp())) return true;
    for (const h of signedInHosts(this.cfg)) if ((await probes.edgeCertificate(h))[0] === null) return false;
    return true;
  }

  // The Access for SaaS OIDC app the gate signs in with; its secret is shown only at creation, so a lost one means a
  // new app.
  async signInApp(policy: string, idps: string[]): Promise<void> {
    const hosts = signedInHosts(this.cfg);
    const warp = !(await this.accountAllowsClientSignIn());
    const saas: Json = {
      auth_type: 'oidc',
      redirect_uris: hosts.map((h) => `https://${h}${CALLBACK}`),
      grant_types: ['authorization_code_with_pkce'],
      scopes: ['openid', 'email', 'profile'],
      allow_pkce_without_client_secret: false,
    };
    const body: Json = {
      name: this.named('sign-in'),
      type: 'saas',
      app_launcher_visible: false,
      policies: [{ id: policy, precedence: 1 }],
      allowed_idps: idps,
      auto_redirect_to_identity: idps.length === 1,
      saas_app: saas,
    };
    if (warp) body['allow_authenticate_via_warp'] = true; // left out otherwise: a PUT replaces the rest
    const apps = await this.apps();
    const named = apps.filter((a) => a['name'] === body['name']);
    const mine = gateSecret(this.cfg, 'client_id');
    let found = named.find((a) => mine && obj(a['saas_app'])['client_id'] === mine);
    if (found && !gateSecret(this.cfg, 'client_secret')) found = undefined;
    const sortedOf = (v: unknown): string[] => (Array.isArray(v) ? (v as unknown[]).map(s).sort() : []);
    if (found) {
      const have = obj(found['saas_app']);
      if (
        !same(sortedOf(have['redirect_uris']), sortedOf(saas['redirect_uris'])) ||
        !same(sortedOf(have['scopes']), sortedOf(saas['scopes'])) ||
        !same(sortedOf(have['grant_types']), sortedOf(saas['grant_types'])) ||
        !same(
          objs(found['policies']).map((p) => p['id']),
          [policy],
        ) ||
        !same(sortedOf(found['allowed_idps']), [...idps].sort()) ||
        Boolean(found['allow_authenticate_via_warp']) !== warp
      ) {
        body['saas_app'] = { ...saas, client_id: mine }; // a PUT replaces the app: keep its client
        await this.write(
          `update Access application ${s(body['name'])} (OIDC sign-in for the gate)`,
          'PUT',
          `/accounts/${this.account}/access/apps/${s(found['id'])}`,
          body,
        );
      }
    } else {
      const facts = this.httpsFacts(apps);
      this.httpsMove(facts, { ...facts, sign_in: true });
      const made = await this.write(
        `create Access application ${s(body['name'])} (OIDC sign-in for the gate): ${hosts.join(', ')}`,
        'POST',
        `/accounts/${this.account}/access/apps`,
        body,
      );
      const client = obj(obj(made)['saas_app']);
      if (made && !(client['client_id'] && client['client_secret'])) {
        throw new Failed(`Cloudflare made ${s(body['name'])} but returned no client id and secret: run setup again`);
      }
      if (made) {
        saveGateSecret(this.cfg, 'client_id', s(client['client_id']));
        saveGateSecret(this.cfg, 'client_secret', s(client['client_secret']));
        await this.plan.do(`saved its client id and secret to ${gateDir(this.cfg)} (only the gate reads them)`);
      }
    }
    for (const old of named.filter((a) => a !== found)) {
      await this.write(
        `remove the replaced Access application ${s(old['name'])} (${s(obj(old['saas_app'])['client_id']) || 'None'})`,
        'DELETE',
        `/accounts/${this.account}/access/apps/${s(old['id'])}`,
      );
    }
  }

  // https turned off: agentlab's own OIDC application goes (after the people's app is back to port 80).
  async dropSignIn(): Promise<void> {
    const apps = await this.apps();
    const facts = this.httpsFacts(apps);
    for (const app of apps.filter((a) => a['name'] === this.named('sign-in'))) {
      this.httpsMove(facts, { ...facts, sign_in: false });
      await this.write(
        `remove Access application ${s(app['name'])} (https is off)`,
        'DELETE',
        `/accounts/${this.account}/access/apps/${s(app['id'])}`,
      );
    }
  }

  // The gate redirects HTTP to HTTPS only while this marker file exists.
  async markLive(on: boolean): Promise<void> {
    const path = `${gateDir(this.cfg)}/${LIVE}`;
    if (!on) {
      // always a legal move: only live and broken have the marker, and both may drop it
      if (exists(path))
        await this.plan.do('stop redirecting plain HTTP to HTTPS', null, () => {
          unlinkSync(path);
        });
      return;
    }
    if (exists(path)) return;
    const apps = await this.apps();
    const app = apps.find((a) => a['name'] === this.name) ?? {};
    const covered = new Set(
      objs(app['destinations'])
        .filter((d) => d['port_range'] === '443')
        .map((d) => s(d['hostname'])),
    );
    if (
      privateHosts(this.cfg).every((h) => covered.has(h)) &&
      Object.keys(GATE_FILES).every((k) => gateSecret(this.cfg, k))
    ) {
      const facts = this.httpsFacts(apps);
      this.httpsMove(facts, { ...facts, live: true });
      await this.plan.do('redirect plain HTTP to HTTPS (Access covers port 443)', null, () =>
        saveGateSecret(this.cfg, LIVE, new Date(clock.now() * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')),
      );
    }
  }

  async dropAppsBypass(): Promise<void> {
    for (const app of (await this.apps()).filter((a) => a['name'] === this.named('apps'))) {
      await this.write(
        `remove Access application ${s(app['name'])} (bypass)`,
        'DELETE',
        `/accounts/${this.account}/access/apps/${s(app['id'])}`,
      );
    }
    const policies = await this.api.list('GET', `/accounts/${this.account}/access/policies`);
    for (const p of policies.filter((x) => x['name'] === this.named('apps'))) {
      await this.write(
        `remove Access policy ${s(p['name'])}`,
        'DELETE',
        `/accounts/${this.account}/access/policies/${s(p['id'])}`,
      );
    }
  }

  async privateIngress(tunnel: string): Promise<void> {
    const want = { ingress: [{ service: 'http_status:404' }], 'warp-routing': { enabled: true } };
    const path = `/accounts/${this.account}/cfd_tunnel/${tunnel}/configurations`;
    const current = tunnel.startsWith('<') ? {} : await this.api.object('GET', path);
    const have = obj(current['config']);
    const ingress = objs(have['ingress']).map((r) =>
      Object.fromEntries(['hostname', 'service'].filter((k) => r[k]).map((k) => [k, r[k]])),
    );
    if (!same(ingress, want.ingress) || !obj(have['warp-routing'])['enabled']) {
      await this.write('set the tunnel to private routing only (no public hostnames)', 'PUT', path, { config: want });
    }
  }

  // A private hostname route per name; stale agentlab routes go, another owner's route on a name stops setup.
  async hostnameRoutes(tunnel: string): Promise<void> {
    const path = `/accounts/${this.account}/zerotrust/routes/hostname`;
    let routes: Json[];
    try {
      routes = await this.api.list('GET', path);
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) throw error;
      throw new Needs(`the token may not manage tunnel hostname routes: add "${PERMISSIONS.routes}"`);
    }
    const hosts = render.privateNames(this.cfg);
    for (const host of hosts) {
      const sameHost = routes.filter((r) => r['hostname'] === host);
      if (sameHost.some((r) => r['tunnel_id'] === tunnel)) continue;
      if (sameHost.some((r) => r['comment'] !== this.name)) {
        throw new Failed(`${host} already has a hostname route to another tunnel (not agentlab's): remove it first`);
      }
      for (const r of sameHost) await this.write(`remove the old route for ${host}`, 'DELETE', `${path}/${s(r['id'])}`);
      await this.write(`route ${host} over the tunnel (private hostname)`, 'POST', path, {
        hostname: host,
        tunnel_id: tunnel,
        comment: this.name,
      });
    }
    for (const r of routes) {
      if (r['comment'] === this.name && !hosts.includes(s(r['hostname']))) {
        await this.write(`remove the route for ${s(r['hostname'])}`, 'DELETE', `${path}/${s(r['id'])}`);
      }
    }
  }

  // Remove the public DNS records agentlab made (by comment, pointing at its tunnel); others stay.
  async dropPublicDns(tunnel: string): Promise<void> {
    const zoneName = this.cfg.cloudflare.zone;
    const zones = zoneName ? await this.api.list('GET', `/zones?name=${zoneName}`) : [];
    if (!zones[0]) return;
    const zone = s(zones[0]['id']);
    const target = `${tunnel}.cfargotunnel.com`;
    for (const r of await this.api.list('GET', `/zones/${zone}/dns_records?per_page=500`)) {
      if (r['comment'] === this.name && r['content'] === target) {
        await this.write(
          `remove the public DNS record ${s(r['name'])}`,
          'DELETE',
          `/zones/${zone}/dns_records/${s(r['id'])}`,
        );
      }
    }
  }

  // Write discovered values into cluster.toml (the gate reads team and audience from there).
  async remember(configPath: string, values: [string, string, string][]): Promise<void> {
    const text = readFileSync(configPath, 'utf8');
    const current = parseToml(text, configPath);
    let next = text;
    for (const [section, key, value] of values) {
      const [head = '', sub] = section.split('.');
      const top = obj(current[head]);
      const table = sub ? obj(top[sub]) : top;
      if (!value || table[key] === value) continue;
      if (this.plan.dry) {
        await this.plan.do(`write [${section}] ${key} = ${value} into ${configPath}`);
        continue;
      }
      next = tomledit.setKey(next, section, key, value);
      await this.plan.do(`wrote [${section}] ${key} into ${configPath}`);
    }
    if (next !== text) editKeeping(configPath, next);
  }

  // Back to public: agentlab's own private hostname routes (by comment) go; anyone else's stay.
  async dropHostnameRoutes(): Promise<void> {
    const path = `/accounts/${this.account}/zerotrust/routes/hostname`;
    let routes: Json[];
    try {
      routes = await this.api.list('GET', path);
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) throw error;
      return;
    }
    for (const r of routes) {
      if (r['comment'] === this.name)
        await this.write(`remove the private route for ${s(r['hostname'])}`, 'DELETE', `${path}/${s(r['id'])}`);
    }
  }

  // Make agentlab's Gateway rules match gateway.wanted, ahead of every other rule.
  async gatewayRules(): Promise<gateway.Seen> {
    const path = `/accounts/${this.account}/gateway/rules`;
    let all: Json[];
    try {
      all = await this.api.list('GET', path);
    } catch (error) {
      if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) throw error;
      throw new Needs(`the token may not read Gateway rules: add "${PERMISSIONS.devices}"`);
    }
    const ours = new Map(all.filter((r) => this.isOurs(r)).map((r) => [s(r['name']), r]));
    const theirs = all.filter((r) => !ours.has(s(r['name'])));
    const specs = gateway.wanted(this.cfg);
    const [slots, moves] = gateway.places(theirs, specs.length);
    for (const [r, to] of moves) {
      const kept = Object.fromEntries(gateway.RULE_FIELDS.filter((k) => k in r && r[k] !== null).map((k) => [k, r[k]]));
      await this.write(
        `move your network rule "${s(r['name'])}" from precedence ${s(r['precedence'])} to ${to}, so agentlab's ` +
          'rules can go first (its order among your rules and everything else about it stay the same)',
        'PUT',
        `${path}/${s(r['id'])}`,
        { ...kept, precedence: to },
      );
    }
    const keep = new Set<string>();
    const bodies: gateway.Rule[] = specs.map((w, n) => {
      const name = this.named(w.suffix);
      keep.add(name);
      const spec: gateway.RuleSpec = { filters: w.filters, action: w.action, traffic: w.traffic, identity: w.identity };
      return {
        name,
        description: `made by agentlab (${gateway.stamp(spec)}); agentctl cloudflare setup keeps it in step`,
        enabled: true,
        precedence: slots[n] ?? 0,
        ...spec,
      };
    });
    const what = "agentlab's people reach agentlab, ahead of the account's own rules";
    const stale = [...ours.values()].filter((r) => !keep.has(s(r['name'])));
    // A precedence is held by one rule at a time: a rule that moves is removed first and added back in order; one
    // that only changes what it matches is updated in place, so it never lapses.
    const moved = bodies.filter((b) => ours.has(b.name) && ours.get(b.name)?.['precedence'] !== b.precedence);
    for (const r of [...stale, ...moved.map((b) => ours.get(b.name) ?? {})]) {
      await this.write(`remove the Gateway rule "${s(r['name'])}"`, 'DELETE', `${path}/${s(r['id'])}`);
    }
    for (const body of bodies) {
      const have = moved.includes(body) ? undefined : ours.get(body.name);
      const stamped = have !== undefined && s(have['description']).includes(gateway.stamp(gateway.specOf(body)));
      try {
        if (have === undefined) await this.write(`add the Gateway rule "${body.name}": ${what}`, 'POST', path, body);
        else if (!stamped || !have['enabled']) {
          await this.write(`update the Gateway rule "${body.name}": ${what}`, 'PUT', `${path}/${s(have['id'])}`, body);
        }
      } catch (error) {
        if (!(error instanceof Failed)) throw error;
        warn(`Cloudflare refused the Gateway rule "${body.name}" (${error.message}); run setup again, or report it`);
      }
    }
    return { rules: theirs.length };
  }

  // A Gateway rule agentlab made for this cluster (by its name).
  isOurs(rule: Json): boolean {
    const name = s(rule['name']);
    return name === this.name || name.startsWith(`${this.name} `);
  }

  // No client in front any more: agentlab's Gateway rules go; nobody else's are touched.
  async dropGatewayRules(): Promise<void> {
    const path = `/accounts/${this.account}/gateway/rules`;
    let all: Json[];
    try {
      all = await this.api.list('GET', path);
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      return;
    }
    for (const r of all)
      if (this.isOurs(r))
        await this.write(`remove the Gateway rule "${s(r['name'])}"`, 'DELETE', `${path}/${s(r['id'])}`);
  }

  // 'private' (404-only, warp-routing on), 'public' (hostnames on the tunnel), or '' (no tunnel/config yet).
  async currentIngress(tunnel: string): Promise<IngressState> {
    if (tunnel.startsWith('<')) return '';
    let conf: Json;
    try {
      conf = obj(
        (await this.api.object('GET', `/accounts/${this.account}/cfd_tunnel/${tunnel}/configurations`))['config'],
      );
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return '';
    }
    if (objs(conf['ingress']).some((r) => r['hostname'])) return 'public';
    return obj(conf['warp-routing'])['enabled'] ? 'private' : '';
  }

  // Read-only check of everything the run needs, before any change (dry runs too); a gap is exit 2 with the fix.
  async preflight(): Promise<string[]> {
    const gaps: string[] = [];
    const { cfg, account } = this;
    const priv = privateNetwork(cfg);
    const warp = priv || cfg.auth.cloudflare.require_warp;
    const reads: [PermissionKey, string][] = [];
    if (cfg.auth.ingress === 'cloudflared') {
      reads.push(['tunnels', `/accounts/${account}/cfd_tunnel?per_page=1`]);
      if (cfg.cloudflare.zone) reads.push(['dns', `/zones?name=${cfg.cloudflare.zone}`]);
    }
    if (cfg.auth.mode === 'cloudflare-access') {
      reads.push(
        ['access', `/accounts/${account}/access/apps`],
        ['access', `/accounts/${account}/access/policies`],
        ['idps', `/accounts/${account}/access/identity_providers`],
      );
    }
    if (priv)
      reads.push(
        ['routes', `/accounts/${account}/zerotrust/routes/hostname`],
        ['devices', `/accounts/${account}/gateway/rules`],
      );
    if (warp) reads.push(['devices', `/accounts/${account}/devices/settings`]);
    for (const [key, path] of reads) {
      try {
        await this.api.call('GET', path);
      } catch (error) {
        if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) throw error;
        gaps.push(`add "${PERMISSIONS[key]}" to the token`);
      }
    }
    for (const key of await missingEditPermissions(this.api, account, neededPermissions(cfg))) {
      gaps.push(`add "${PERMISSIONS[key]}" to the token (it can read but not change this)`);
    }
    if (warp) {
      try {
        await this.api.call('GET', `/accounts/${account}/access/organizations`);
      } catch (error) {
        if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) throw error;
        gaps.push(`add "${PERMISSIONS.org}" to the token (for the client session setting)`);
      }
    }
    return [...new Set(gaps)];
  }

  // Turn on the account settings clients need, only when off or unset (never shorten the session or disable the proxy).
  async prerequisites(): Promise<void> {
    const priv = privateNetwork(this.cfg);
    if (!(priv || this.cfg.auth.cloudflare.require_warp)) return;
    const path = `/accounts/${this.account}/access/organizations`;
    const org = await this.api.object('GET', path);
    if (!org['warp_auth_session_duration']) {
      const duration = this.cfg.cloudflare.client_session || '24h';
      const body = Object.fromEntries(Object.entries(org).filter(([k]) => !ORG_READ_ONLY.includes(k)));
      body['warp_auth_session_duration'] = duration;
      await this.write(
        `set the Cloudflare One Client authentication session duration to ${duration} (it had none)`,
        'PUT',
        path,
        body,
      );
    }
    for (const gap of await reauthGaps(this.cfg, this.api, this.account, org)) {
      const added = gap.missing.map((h) => ({ host: h, description: 'agentlab: client re-authentication' }));
      await this.write(
        `add ${gap.missing.join(', ')} to the Include list of the ${gap.profile} device profile (re-authentication goes ` +
          'through the client; nothing is removed)',
        'PUT',
        gap.path,
        [...gap.have, ...added],
      );
    }
    if (priv) {
      const devices = `/accounts/${this.account}/devices/settings`;
      const settings = await this.api.object('GET', devices);
      const off = ['gateway_proxy_enabled', 'gateway_udp_proxy_enabled'].filter((k) => !settings[k]);
      if (off.length) {
        const names = off.map((k) => (k === 'gateway_proxy_enabled' ? 'TCP' : 'UDP')).join(' and ');
        await this.write(
          `turn on the Gateway proxy for ${names} (it was off)`,
          'PATCH',
          devices,
          Object.fromEntries(off.map((k) => [k, true])),
        );
      }
    }
  }

  // Append agentlab's policy to the account's device enrollment app, after the existing ones (kept in order).
  async enrollment(policy: string): Promise<void> {
    const app = (await this.apps()).find((a) => a['type'] === 'warp');
    if (!app) {
      throw new Needs(
        'this account has no device enrollment settings yet: open Zero Trust → Team & Resources → Devices ' +
          'once (it creates them), then run agentctl setup again',
      );
    }
    const have = objs(app['policies']);
    if (have.some((p) => p['id'] === policy)) return;
    const top = Math.max(
      0,
      ...have.map((p, i) => (typeof p['precedence'] === 'number' && p['precedence'] ? p['precedence'] : i + 1)),
    );
    const body = Object.fromEntries(Object.entries(app).filter(([k]) => !APP_READ_ONLY.includes(k)));
    body['policies'] = [...have, { id: policy, precedence: top + 1 }];
    await this.write(
      `let ${this.named('')} enroll the Cloudflare One client (added after the ${have.length} existing enrollment policies)`,
      'PUT',
      `/accounts/${this.account}/access/apps/${s(app['id'])}`,
      body,
    );
  }
}

export const ORG_READ_ONLY = ['created_at', 'updated_at'];
export const APP_READ_ONLY = ['id', 'uid', 'aud', 'created_at', 'updated_at'];

export const GATEWAY_PROXY_FIX =
  'agentctl cloudflare setup turns the Gateway proxy on (with "Account · Zero Trust → Edit"); or turn on "Allow ' +
  'Secure Web Gateway to proxy traffic" yourself under Zero Trust → Traffic policies → Traffic settings';
export const CLIENT_SESSION_FIX =
  'the account needs a Cloudflare One Client authentication session duration: agentlab sets it when the token has ' +
  '"Account · Access: Organizations → Edit"; or set it yourself under Zero Trust → Access → Settings (newer ' +
  'dashboards: Access controls → Access settings), e.g. 24h';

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

// The names of the token's permission groups, or null when the token may not read itself (the usual case).
export async function ownPermissionGroups(api: Api, account: string): Promise<string[] | null> {
  const places: [string, string | null][] = [
    ['/user/tokens/verify', '/user/tokens/{}'],
    [`/accounts/${account}/tokens/verify`, null],
  ];
  for (const [verify, read] of places) {
    let tokenId: string;
    try {
      tokenId = s((await api.object('GET', verify))['id']);
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      continue;
    }
    if (!tokenId) continue;
    const paths = [...(read ? [read.replace('{}', tokenId)] : []), `/accounts/${account}/tokens/${tokenId}`];
    for (const path of paths) {
      let me: Json;
      try {
        me = await api.object('GET', path);
      } catch (error) {
        if (!(error instanceof Failed)) throw error;
        continue;
      }
      return objs(me['policies']).flatMap((p) => objs(p['permission_groups']).map((g) => s(g['name']).toLowerCase()));
    }
  }
  return null;
}

// Areas the token may read but provably not change; [] when its permission list is unreadable.
export async function missingEditPermissions(
  api: Api,
  account: string,
  keys: PermissionKey[],
): Promise<PermissionKey[]> {
  const groups = await ownPermissionGroups(api, account);
  if (!groups?.length) return [];
  const writes = groups.filter((g) => g.includes('write') || g.includes('edit'));
  return keys.filter((k) => {
    const fragments = EDIT_GROUPS[k];
    return fragments !== undefined && !writes.some((g) => fragments.some((f) => g.includes(f)));
  });
}

export async function setup(cfg: Cluster, plan: Plan, configPath: string, fetcher?: Fetch): Promise<void> {
  if (cfg.auth.ingress !== 'cloudflared' && cfg.auth.mode !== 'cloudflare-access') {
    throw new Failed(`nothing to set up: auth.mode is ${cfg.auth.mode} with ${cfg.auth.ingress} ingress`);
  }
  const st = new Setup(cfg, await apiFor(cfg, fetcher), plan);
  const priv = privateNetwork(cfg);
  const tunneled = cfg.auth.ingress === 'cloudflared';
  const access = cfg.auth.mode === 'cloudflare-access';
  const gaps = await st.preflight();
  if (gaps.length) throw new Needs(await stuckMessage(st, await knownTunnel(st, tunneled), gaps));
  try {
    await st.prerequisites();
  } catch (error) {
    if (!(error instanceof Needs)) throw error;
    throw new Needs(await stuckMessage(st, await knownTunnel(st, tunneled), [error.message]));
  }
  const tunnel = tunneled ? await st.tunnel() : '';
  // Make before break: the new way in exists before the tunnel switches; the old way's leftovers go last.
  if (tunneled) {
    if (priv) await st.hostnameRoutes(tunnel);
    else await st.dns(tunnel);
  }
  const cf = cfg.cloudflare;
  const found: [string, string, string][] = [
    ['cloudflare', 'account_id', cf.account_id],
    ['cloudflare', 'zone', cf.zone],
  ];
  const https = privateHttps(cfg);
  let port443 = false;
  if (access) {
    if (!https && !plan.dry) await st.markLive(false); // the redirect stops before Access stops covering 443
    const auth = cfg.auth.cloudflare;
    // the sign-in app and the gate's client must exist before 443 joins the people's app
    const peopleApp = await st.access(https);
    auth.audience = peopleApp.aud || auth.audience;
    port443 = peopleApp.port_443;
    if (priv) {
      await st.enrollment(await st.peoplePolicy());
      const seen = await st.gatewayRules();
      say(`  Gateway: agentlab's rule sits ahead of the account's ${seen.rules} own`);
    } else {
      await st.dropGatewayRules();
    }
    found.push(['auth.cloudflare', 'team', auth.team], ['auth.cloudflare', 'audience', auth.audience]);
  }
  if (tunneled) {
    if (priv) await st.privateIngress(tunnel);
    else await st.ingress(tunnel);
    await st.token(tunnel);
  }
  await st.remember(configPath, found);
  if (access && (priv || (cfg.auth.cloudflare.require_warp && !pairHosts(cfg).length))) {
    await st.dropAppsBypass(); // a Bypass app left from a public setup would be a way around the client
  }
  if (tunneled) {
    if (priv) await st.dropPublicDns(tunnel);
    else await st.dropHostnameRoutes();
  }
  if (access && https && !plan.dry) await st.markLive(true);
  if (access && !https) await st.dropSignIn();
  let where = priv ? 'private: Cloudflare One client only' : 'public sign-in page';
  if (https) where += port443 ? ', HTTPS' : ', HTTPS once the edge has its certificate (agentctl apply)';
  const names = priv ? render.privateNames(cfg) : hostnames(cfg);
  say(`  Cloudflare: ${names.join(', ')} -> tunnel ${st.name} (${where}); ${people(cfg).length} people may sign in`);
}

export async function knownTunnel(st: Setup, tunneled: boolean): Promise<string> {
  try {
    return tunneled ? await st.findTunnel() : '';
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    return '';
  }
}

// The preflight's gaps, plus a note when an earlier run left the tunnel switched without its way in.
export async function stuckMessage(st: Setup, tunnel: string, gaps: string[]): Promise<string> {
  const msg = `before Cloudflare can be set up: ${gaps.join('; ')}. Edited tokens keep their value. Then run agentctl setup again.`;
  if (!tunnel) return msg;
  const now = await st.currentIngress(tunnel);
  if (privateNetwork(st.cfg) && now === 'private') {
    return (
      `${msg} Right now the agents are not reachable: an earlier run already switched the tunnel to private. The ` +
      'next run finishes the private setup; to have the public sign-in page back meanwhile, set ' +
      '[auth.cloudflare] network = "public" and run agentctl cloudflare setup.'
    );
  }
  if (now === 'public') return `${msg} Nothing was changed: the current public sign-in page keeps working until then.`;
  return msg;
}

// After apply: once the edge's certificate is trusted, add 443 to the people's app and start redirecting HTTP.
export async function finishHttps(
  cfg: Cluster,
  plan: Plan,
  fetcher?: Fetch,
  wait = CERT_WAIT,
  sleep: Sleep = clock.sleep,
): Promise<void> {
  if (!privateHttps(cfg) || !configured(cfg) || plan.dry) return;
  if (!gateSecret(cfg, 'client_id') || !gateSecret(cfg, 'client_secret')) {
    say('  HTTPS: the sign-in application is not set up yet: run agentctl cloudflare setup');
    return;
  }
  const st = new Setup(cfg, await apiFor(cfg, fetcher), plan);
  const apps = await st.apps();
  if (!apps.some((a) => a['name'] === st.name)) return;
  // deleted by hand: 443 may not join (HTTPS refuses it), setup makes it again
  if (!st.httpsFacts(apps).sign_in)
    throw new HttpsNotReady('the sign-in app is missing; run `agentctl cloudflare setup`');
  const deadline = clock.monotonic() + wait;
  let ready = await st.httpsReady();
  while (!ready && clock.monotonic() < deadline) {
    await sleep(10);
    ready = await st.httpsReady();
  }
  if (!ready) {
    const why = (await probes.edgeCertificate(cfg.domain))[1];
    say(
      `  HTTPS: the edge has no trusted certificate for ${cfg.domain} yet (${why}); plain HTTP keeps ` +
        'working. The edge log says why (docker logs of the edge); agentctl apply tries again.',
    );
    return;
  }
  await st.access(false, true);
  await st.markLive(true);
}

// On apply, once `cloudflare setup` has created them: the Access policy equal to owners + admins; on private, the
// Gateway rules and the hostname routes (a name added since, like Bark's) in step.
export async function syncPeople(cfg: Cluster, plan: Plan, fetcher?: Fetch): Promise<void> {
  if (cfg.auth.mode !== 'cloudflare-access' || !configured(cfg)) return;
  const st = new Setup(cfg, await apiFor(cfg, fetcher), plan);
  const policies = await st.api.list('GET', `/accounts/${st.account}/access/policies`);
  if (!policies.some((p) => p['name'] === st.named(''))) return;
  await st.peoplePolicy();
  if (!privateNetwork(cfg)) return;
  // an apply or update never stops here; `cloudflare setup` shows the details
  try {
    await st.gatewayRules();
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    warn(`Gateway rules not updated: ${error.message}`);
  }
  try {
    const tunnel = await st.findTunnel();
    if (tunnel) await st.hostnameRoutes(tunnel);
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    warn(`hostname routes not updated: ${error.message}`);
  }
}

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

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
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

export interface ReauthGap {
  profile: string; // the device profile, as shown to people
  path: string; // its Include list's API path
  have: Json[]; // its Include list now
  missing: string[]; // hosts it lacks
}

// Include-mode profiles lacking hosts needed to re-authenticate.
export async function reauthGaps(cfg: Cluster, api: Api, account: string, org: Json): Promise<ReauthGap[]> {
  if (!(privateNetwork(cfg) || cfg.auth.cloudflare.require_warp)) return [];
  const providers = await api.list('GET', `/accounts/${account}/access/identity_providers`);
  const team = s(org['auth_domain']) || `${cfg.auth.cloudflare.team}.cloudflareaccess.com`;
  const want = [team, ...idpHosts(cfg, providers)];
  const base = `/accounts/${account}/devices/policy`;
  const profiles: [string, string, Json][] = [['default', `${base}/include`, await api.object('GET', base)]];
  for (const p of await api.list('GET', `/accounts/${account}/devices/policies`)) {
    if (!p['default']) profiles.push([pyRepr(p['name'] || p['policy_id']), `${base}/${s(p['policy_id'])}/include`, p]);
  }
  const gaps: ReauthGap[] = [];
  for (const [profile, path, prof] of profiles) {
    const have = objs(prof['include']);
    if (!have.length || (Array.isArray(prof['exclude']) && (prof['exclude'] as unknown[]).length)) continue;
    const missing = want.filter((h) => !have.some((e) => e['host'] === h));
    if (missing.length) gaps.push({ profile, path, have, missing });
  }
  return gaps;
}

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

export function neededPermissions(cfg: Cluster): PermissionKey[] {
  const keys: PermissionKey[] = ['tunnels', 'dns', 'access', 'idps', 'org'];
  if (privateNetwork(cfg)) keys.push('routes', 'devices');
  else if (cfg.auth.cloudflare.require_warp) keys.push('devices');
  return keys;
}

// True when Cloudflare accepts the token (user tokens and account-owned tokens verify at different paths).
export async function verifyToken(api: Api, account: string): Promise<boolean> {
  for (const path of ['/user/tokens/verify', `/accounts/${account}/tokens/verify`]) {
    try {
      if ((await api.object('GET', path))['status'] === 'active') return true;
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
    }
  }
  return false;
}

// Read-only probes of what the token may do, for doctor: [capability, ok]; can't prove Edit.
export async function probeToken(cfg: Cluster, fetcher?: Fetch): Promise<[PermissionKey, boolean][] | null> {
  const api = await apiFor(cfg, fetcher);
  const account = cfg.cloudflare.account_id;
  if (!(await verifyToken(api, account))) return null;
  const checks: [PermissionKey, () => Promise<unknown>][] = [];
  if (cfg.auth.ingress === 'cloudflared') {
    checks.push(['tunnels', () => api.call('GET', `/accounts/${account}/cfd_tunnel?per_page=1`)]);
    checks.push(['dns', () => zoneRecords(api, cfg.cloudflare.zone)]);
  }
  if (cfg.auth.mode === 'cloudflare-access') {
    checks.push(['access', () => api.call('GET', `/accounts/${account}/access/apps`)]);
    checks.push(['idps', () => api.call('GET', `/accounts/${account}/access/identity_providers`)]);
    if (!cfg.auth.cloudflare.team)
      checks.push(['org', () => api.call('GET', `/accounts/${account}/access/organizations`)]);
    if (privateNetwork(cfg))
      checks.push(['routes', () => api.call('GET', `/accounts/${account}/zerotrust/routes/hostname`)]);
    if (privateNetwork(cfg) || cfg.auth.cloudflare.require_warp) {
      checks.push(['devices', () => api.call('GET', `/accounts/${account}/devices/settings`)]);
    }
  }
  const out: [PermissionKey, boolean][] = [];
  for (const [name, probe] of checks) {
    try {
      await probe();
      out.push([name, true]);
    } catch (error) {
      if (!(error instanceof Failed)) throw error;
      out.push([name, false]);
    }
  }
  return out;
}

async function tryRead<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof Failed)) throw error;
    return undefined;
  }
}

// Read-only doctor facts for network = "private" or require_warp.
export async function clientOnlyChecks(cfg: Cluster, fetcher?: Fetch): Promise<Fact[]> {
  const api = await apiFor(cfg, fetcher);
  const account = cfg.cloudflare.account_id;
  const st = new Setup(cfg, api, new Plan(true));
  const out: Fact[] = [];
  const priv = privateNetwork(cfg);
  const settings = await tryRead(() => api.object('GET', `/accounts/${account}/devices/settings`));
  if (settings) {
    out.push([
      'gateway-proxy',
      Boolean(settings['gateway_proxy_enabled']),
      'Gateway proxy is on (the client sends web traffic through Gateway)',
      GATEWAY_PROXY_FIX,
      priv ? 'error' : 'warning',
    ]);
  } else {
    out.push([
      'gateway-proxy',
      true,
      "couldn't read the client settings with this token: check the Gateway proxy is on (Zero Trust → " +
        'Traffic policies → Traffic settings)',
      '',
      'info',
    ]);
  }
  let orgSignIn = false;
  const org = (await tryRead(() => api.object('GET', `/accounts/${account}/access/organizations`))) ?? null;
  if (org) {
    orgSignIn = Boolean(org['allow_authenticate_via_warp']);
    out.push([
      'client-session',
      Boolean(org['warp_auth_session_duration']),
      'a Cloudflare One Client authentication session duration is set (client sessions can sign in)',
      CLIENT_SESSION_FIX,
      'error',
    ]);
  } else {
    out.push(['client-session', true, `couldn't read it: ${CLIENT_SESSION_FIX}`, '', 'info']);
  }
  const gaps = await tryRead(() => reauthGaps(cfg, api, account, org ?? {}));
  if (gaps) {
    out.push([
      'client-reauth',
      !gaps.length,
      gaps.length
        ? `${gaps.map((g) => `the ${g.profile} device profile is in Include mode without ${g.missing.join(', ')}`).join('; ')}` +
          ': an expired client asks to be connected and cannot be'
        : 'an expired client session can re-authenticate (Include-mode profiles list the team domain and the ' +
          'sign-in provider)',
      'agentctl cloudflare setup',
      'error',
    ]);
  } else {
    out.push(['client-reauth', true, "couldn't read the device profiles with this token", '', 'info']);
  }
  const apps = await api.list('GET', `/accounts/${account}/access/apps`);
  const app = apps.find((a) => a['name'] === st.name);
  out.push([
    'client-sign-in',
    Boolean(app?.['allow_authenticate_via_warp']) || orgSignIn,
    'devices on the client are signed in with their client session (no browser login; the T3 apps work)',
    'agentctl cloudflare setup; also check Zero Trust → Settings → WARP Client → Device enrollment: ' +
      '"WARP authentication identity" on',
    'error',
  ]);
  if (priv) {
    const hosts = render.privateNames(cfg);
    const kinds = new Set(objs(app?.['destinations']).map((d) => d['type']));
    out.push([
      'private-app',
      kinds.size === 1 && kinds.has('private'),
      'the Access application covers the private hostnames only',
      'agentctl cloudflare setup',
      'error',
    ]);
    const routes = await tryRead(() => api.list('GET', `/accounts/${account}/zerotrust/routes/hostname`));
    if (routes === undefined) {
      out.push(['hostname-routes', false, 'tunnel hostname routes readable', `add "${PERMISSIONS.routes}"`, 'error']);
    } else {
      const missing = hosts.filter((h) => !routes.some((r) => r['hostname'] === h));
      out.push([
        'hostname-routes',
        !missing.length,
        missing.length ? `no hostname route for ${missing.join(', ')}` : 'every name is routed over the tunnel',
        'agentctl cloudflare setup',
        'error',
      ]);
    }
    const publicNames: string[] = [];
    const zone = cfg.cloudflare.zone;
    const zones = zone ? await api.list('GET', `/zones?name=${zone}`) : [];
    const zoneId = zones[0] ? s(zones[0]['id']) : '';
    for (const host of zoneId ? hosts : []) {
      const found = await api.call('GET', `/zones/${zoneId}/dns_records?name=${host}`);
      if (Array.isArray(found) ? found.length : found) publicNames.push(host);
    }
    out.push([
      'no-public-dns',
      !publicNames.length,
      publicNames.length
        ? `public DNS records exist for ${publicNames.join(', ')} (the names resolve outside the client)`
        : 'no public DNS records for the private names',
      "agentctl cloudflare setup removes agentlab's own; remove any others in DNS → Records",
      'warning',
    ]);
    const warpApp = apps.find((a) => a['type'] === 'warp');
    const policies = await api.list('GET', `/accounts/${account}/access/policies`);
    const ours = policies.find((p) => p['name'] === st.name)?.['id'];
    const enrolled = Boolean(warpApp && ours && objs(warpApp['policies']).some((p) => p['id'] === ours));
    out.push([
      'client-enrollment',
      enrolled,
      "agentlab's people may enroll the Cloudflare One client",
      'agentctl cloudflare setup (adds its policy to device enrollment, keeping the others)',
      'error',
    ]);
    out.push(...(await enrollmentExposure(cfg, api, account, apps, st.name)));
  }
  if (privateHttps(cfg)) out.push(...(await httpsChecks(cfg, apps, app, st, orgSignIn)));
  if (cfg.auth.cloudflare.require_warp) {
    const policies = await api.list('GET', `/accounts/${account}/access/policies`);
    const ppl = policies.find((p) => p['name'] === st.name) ?? {};
    const posture = objs(ppl['require']).some((r) => 'device_posture' in r);
    out.push([
      'require-client',
      posture,
      'the sign-in policy requires the Cloudflare One client (Gateway device check)',
      'agentctl cloudflare setup',
      'error',
    ]);
  }
  return out;
}

// Read-only private HTTPS checks: edge certificate, gate sign-in app and secrets, 443 on the people's app, redirect.
export async function httpsChecks(
  cfg: Cluster,
  apps: Json[],
  app: Json | undefined,
  st: Setup,
  orgSignIn: boolean,
): Promise<Fact[]> {
  const out: Fact[] = [];
  for (const host of signedInHosts(cfg)) {
    const [days, why] = await probes.edgeCertificate(host);
    out.push([
      `certificate-${host}`,
      days !== null && days >= CERT_WARN_DAYS,
      `the edge serves a trusted certificate for ${host}${days !== null ? ` (${days} days left)` : `: ${why}`}`,
      "agentctl apply; if it stays, the edge's log names the Let's Encrypt problem (DNS → Edit on the zone " +
        'for the token in acme_token_file)',
      days === null ? 'error' : 'warning',
    ]);
  }
  const name = st.named('sign-in');
  const mine = gateSecret(cfg, 'client_id');
  const signIn = apps.find((a) => a['name'] === name);
  const saas = obj(signIn?.['saas_app']);
  const want = signedInHosts(cfg)
    .map((h) => `https://${h}${CALLBACK}`)
    .sort();
  const have = (Array.isArray(saas['redirect_uris']) ? (saas['redirect_uris'] as unknown[]).map(s) : []).sort();
  out.push([
    'sign-in-app',
    Boolean(signIn) && saas['client_id'] === mine && same(have, want),
    `the gate signs people in with ${name} (Access for SaaS, OIDC), and holds its client`,
    'agentctl cloudflare setup',
    'error',
  ]);
  out.push([
    'sign-in-client-session',
    Boolean(signIn?.['allow_authenticate_via_warp']) || orgSignIn,
    'the sign-in application accepts the Cloudflare One client session (no login prompt on enrolled devices)',
    'agentctl cloudflare setup sets it; without it people sign in once per session in the browser',
    'info',
  ]);
  out.push([
    'gate-secrets',
    Object.keys(GATE_FILES).every((k) => gateSecret(cfg, k)),
    `the gate has its client and session key (${gateDir(cfg)})`,
    'agentctl cloudflare setup (client), agentctl apply (session key)',
    'error',
  ]);
  const covered = new Set(
    objs(app?.['destinations'])
      .filter((d) => d['port_range'] === '443')
      .map((d) => s(d['hostname'])),
  );
  const missing = privateHosts(cfg).filter((h) => !covered.has(h));
  out.push([
    'https-port',
    !missing.length,
    missing.length
      ? `Access does not cover port 443 for ${missing.join(', ')} yet (plain HTTP works meanwhile)`
      : 'Access covers port 443 for every name',
    'agentctl apply adds it once the certificate is in place',
    'warning',
  ]);
  if (!exists(`${gateDir(cfg)}/${LIVE}`)) {
    out.push([
      'https-live',
      false,
      'plain HTTP is not redirected to HTTPS yet',
      'agentctl apply, once the two above pass',
      'info',
    ]);
    return out;
  }
  for (const h of signedInHosts(cfg)) {
    const [ok, why] = await probes.edgeRedirect(h);
    out.push([
      `https-redirect-${h}`,
      ok,
      ok ? `http://${h} redirects to HTTPS` : `http://${h} does not redirect to HTTPS: ${why}`,
      'agentctl apply; if it persists, open an issue with this line',
      'error',
    ]);
  }
  return out;
}

// An IPv4 or IPv6 network: its version, its first address as a bigint and its prefix length.
interface Net {
  v: 4 | 6;
  base: bigint;
  prefix: number;
}

function parseIp(text: string): [4 | 6, bigint] | null {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(text)) {
    const parts = text.split('.').map(Number);
    if (parts.some((p) => p > 255)) return null;
    return [4, parts.reduce((acc, p) => (acc << 8n) + BigInt(p), 0n)];
  }
  if (!text.includes(':')) return null;
  const [head = '', tail] = text.split('::');
  const a = head ? head.split(':') : [];
  const b = tail === undefined ? [] : tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - a.length - b.length;
  const groups = [...a, ...Array<string>(fill).fill('0'), ...b];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return [6, groups.reduce((acc, g) => (acc << 16n) + BigInt(parseInt(g, 16)), 0n)];
}

export function parseNetwork(text: string): Net | null {
  const [addr = '', len] = text.split('/');
  const ip = parseIp(addr);
  if (!ip) return null;
  const [v, value] = ip;
  const bits = v === 4 ? 32 : 128;
  const prefix = len === undefined ? bits : Number(len);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return null;
  const host = (1n << BigInt(bits - prefix)) - 1n;
  return { v, base: value & ~host, prefix };
}

function netText(n: Net): string {
  if (n.v === 4) {
    const parts = [24n, 16n, 8n, 0n].map((sh) => String((n.base >> sh) & 255n));
    return `${parts.join('.')}/${n.prefix}`;
  }
  const groups = Array.from({ length: 8 }, (_, i) => ((n.base >> BigInt((7 - i) * 16)) & 0xffffn).toString(16));
  return `${groups.join(':').replace(/(^|:)0(:0)+(:|$)/, '::')}/${n.prefix}`;
}

// `net` lies inside `cover` (false across IP versions).
export function within(net: Net, cover: Net): boolean {
  if (net.v !== cover.v || net.prefix < cover.prefix) return false;
  const bits = net.v === 4 ? 32 : 128;
  const mask = ~((1n << BigInt(bits - cover.prefix)) - 1n);
  return (net.base & mask) === cover.base;
}

// Read-only warnings about what open client enrollment could expose elsewhere in the account.
export async function enrollmentExposure(
  cfg: Cluster,
  api: Api,
  account: string,
  apps: Json[],
  ours: string,
): Promise<Fact[]> {
  const out: Fact[] = [];
  const domains = new Set(cfg.auth.allow_domains.map((d) => d.toLowerCase()));
  if (domains.size) {
    const policyList = (await tryRead(() => api.list('GET', `/accounts/${account}/access/policies`))) ?? [];
    const policies = new Map(policyList.map((p) => [p['id'], p]));
    const openApps: string[] = [];
    for (const app of apps) {
      if (s(app['name']).startsWith(ours) || app['type'] === 'warp') continue;
      const appRules = objs(app['policies']).flatMap((ref) => objs((policies.get(ref['id']) ?? ref)['include']));
      const hit = [
        ...new Set(
          appRules
            .filter((r) => 'email_domain' in r)
            .map((r) => s(obj(r['email_domain'])['domain']).toLowerCase())
            .filter((d) => domains.has(d)),
        ),
      ].sort();
      if (hit.length) openApps.push(`${s(app['name'])} admits everyone @${hit.join(', @')}`);
    }
    if (openApps.length) {
      out.push([
        'enrollment-exposure',
        false,
        `${openApps.join('; ')}: anyone who can enroll the Cloudflare One client (your allow_domains) could reach these too`,
        'narrow those applications to the people who need them, or drop allow_domains and list owners; ' +
          'agentlab never changes other applications',
        'warning',
      ]);
    }
  }
  const routes = await tryRead(() => api.list('GET', `/accounts/${account}/teamnet/routes?is_deleted=false`));
  if (routes === undefined) return out;
  const covered = apps
    .flatMap((a) => objs(a['destinations']))
    .filter((d) => d['type'] === 'private' && d['cidr'])
    .map((d) => parseNetwork(s(d['cidr'])))
    .filter((n): n is Net => n !== null);
  const bare: string[] = [];
  for (const r of routes) {
    const net = parseNetwork(s(r['network']));
    if (!net) continue;
    if (!covered.some((c) => within(net, c)))
      bare.push(`${netText(net)} (${s(r['tunnel_name']) || s(r['tunnel_id']) || 'a tunnel'})`);
  }
  if (bare.length) {
    out.push([
      'uncovered-routes',
      true,
      `private routes with no Access application in front: ${bare.join(', ')} (enrolled client devices reach them ` +
        'unless a Gateway network policy stops them)',
      '',
      'info',
    ]);
  }
  return out;
}

async function zoneRecords(api: Api, zoneName: string): Promise<unknown> {
  const zones = await api.list('GET', `/zones?name=${zoneName}`);
  if (!zones[0]) throw new Failed(`zone ${zoneName} not visible to the token`);
  return api.call('GET', `/zones/${s(zones[0]['id'])}/dns_records?per_page=1`);
}

export async function identityProviders(cfg: Cluster, fetcher?: Fetch): Promise<Json[]> {
  const api = await apiFor(cfg, fetcher);
  return api.list('GET', `/accounts/${cfg.cloudflare.account_id}/access/identity_providers`);
}

// [public]: agents' public URLs through a tunnel of their own (never the cluster's: a private setup sets that one's
// ingress to 404 only), whatever auth.mode is. Set up once on apply: the tunnel, its ingress (each wildcard name to the
// edge's `public` entrypoint, nothing else), a proxied wildcard CNAME per name, its token for cloudflared-public.
// Routes themselves need no Cloudflare call (the host's watcher writes them to the edge), so no token leaves the host.
export function publicTunnelName(cfg: Cluster): string {
  return `agentlab-${cfg.name}-public`;
}

export const PUBLIC_TOKEN = 'secrets/cloudflare-public-tunnel.token'; // under <data>, root only

export async function syncPublic(cfg: Cluster, plan: Plan, fetcher?: Fetch): Promise<void> {
  const pub = cfg.public;
  if (!pub.enabled) return;
  if (!configured(cfg)) {
    warn(
      '[public] is on but there is no Cloudflare API token: save one with "Cloudflare Tunnel → Edit" and ' +
        '"Zone · DNS → Edit" (agentctl secret set cloudflare-api), then run agentctl apply',
    );
    return;
  }
  const api = new Api(readFileSync(cfg.cloudflare.api_token_file, 'utf8').trim(), fetcher);
  const zones = await api.list('GET', `/zones?name=${pub.zone}`);
  const zone = zones[0];
  if (!zone) throw new Failed(`[public] zone ${pub.zone} not found for this API token: give it DNS access to the zone`);
  cfg.cloudflare.account_id ||= s(obj(zone['account'])['id']);
  const st = new Setup(cfg, api, plan);
  const name = publicTunnelName(cfg);
  const account = cfg.cloudflare.account_id;
  const found = await api.list('GET', `/accounts/${account}/cfd_tunnel?name=${name}&is_deleted=false`);
  let tunnel = found[0] ? s(found[0]['id']) : '';
  if (!tunnel) {
    const made = await st.write(`create tunnel ${name}`, 'POST', `/accounts/${account}/cfd_tunnel`, {
      name,
      config_src: 'cloudflare',
    });
    tunnel = isObject(made) ? s(made['id']) : '<new tunnel id>';
  }
  const hosts = wildcards(cfg);
  const want: Json[] = [...hosts.map((h) => ({ hostname: h, service: PUBLIC_EDGE })), { service: 'http_status:404' }];
  const path = `/accounts/${account}/cfd_tunnel/${tunnel}/configurations`;
  const current = tunnel.startsWith('<') ? {} : await api.object('GET', path);
  const have = objs(obj(current['config'])['ingress']).map((r) =>
    Object.fromEntries(['hostname', 'service'].filter((k) => r[k]).map((k) => [k, r[k]])),
  );
  if (!same(have, want)) {
    await st.write(`set tunnel ${name} to send ${hosts.join(', ')} to the edge's public entrypoint`, 'PUT', path, {
      config: { ingress: want },
    });
  }
  const zoneId = s(zone['id']);
  const target = `${tunnel}.cfargotunnel.com`;
  for (const host of hosts) {
    const records = await api.list('GET', `/zones/${zoneId}/dns_records?name=${host}`);
    if (records.some((r) => r['type'] === 'CNAME' && r['content'] === target && r['proxied'])) continue;
    const body = { type: 'CNAME', name: host, content: target, proxied: true, comment: name };
    const first = records[0];
    if (first && (records.length > 1 || first['type'] !== 'CNAME' || first['comment'] !== name)) {
      throw new Failed(
        `${host} already has DNS records that are not agentlab's: remove them or change [public] hostname`,
      );
    }
    if (first)
      await st.write(`point ${host} at ${name}`, 'PUT', `/zones/${zoneId}/dns_records/${s(first['id'])}`, body);
    else await st.write(`add DNS ${host} -> ${name}`, 'POST', `/zones/${zoneId}/dns_records`, body);
  }
  // a wildcard of an earlier pattern (or a removed agent) goes
  for (const r of await api.list('GET', `/zones/${zoneId}/dns_records?per_page=500`)) {
    if (r['comment'] === name && !hosts.includes(s(r['name']))) {
      await st.write(`remove the DNS record ${s(r['name'])}`, 'DELETE', `/zones/${zoneId}/dns_records/${s(r['id'])}`);
    }
  }
  const tokenPath = `${cfg.data}/${PUBLIC_TOKEN}`;
  if (tunnel.startsWith('<')) {
    await plan.do(`save the public tunnel token to ${tokenPath}`);
  } else {
    const token = s(await api.call('GET', `/accounts/${account}/cfd_tunnel/${tunnel}/token`));
    if (plan.dry) {
      if (!isFile(tokenPath)) await plan.do(`save the public tunnel token to ${tokenPath}`);
    } else if (writeIfChanged(tokenPath, token, 0o600)) {
      await plan.do(`saved the public tunnel token to ${tokenPath} (cloudflared-public reads its copy)`);
    }
  }
  say(`  Public URLs: ${hosts.join(', ') || 'no agents yet'} -> tunnel ${name} (only routes agents expose)`);
}
