// The gate's test harness: a cluster.json in a scratch folder, Access tokens signed by test keys, a fake onboarding,
// and requests through Fastify's inject (the same handlers a real request reaches).
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditUnavailable, type AuditEvent } from '@agentlab/platform/audit';
import { keyBytes, proof } from '@agentlab/platform/auth';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { exampleCluster } from '@agentlab/platform/cluster/testing';
import type { Logger } from '@agentlab/platform/log';
import { signIn, T3_PORT } from '@agentlab/t3/auth';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { buildGate, type Parts } from '#backend/src/entry/gate.ts';
import {
  SessionsAuditService,
  SessionsConfigService,
  parseRange,
  SessionsEdgeService,
  SessionsNetbirdService,
  SessionsOidcService,
  SessionsOnboardingClient,
  SessionsSecretsService,
  SessionsTokensService,
  type OidcOptions,
  type SessionsOidc,
} from '#backend/src/features/sessions/index.ts';

export const TEAM = 'example';
export const AUD = 'aud-tag-123';
export const ISS = `https://${TEAM}.cloudflareaccess.com`;
export const DOMAIN = 'agents.example.com';
export const HUB = 'agents-hub.example.com';
export const COOLIFY = 'agents-coolify.example.com';

export interface TestKey {
  priv: KeyObject;
  jwk: Record<string, unknown>;
}

export function newKey(kid: string): TestKey {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { priv: privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

export const KEY1 = newKey('k1');
export const KEY2 = newKey('k2');

function b64(data: string | Uint8Array): string {
  return Buffer.from(data).toString('base64url');
}

// A JWT signed with RS256; a claim set to undefined is left out.
export function jwt(claims: Record<string, unknown>, key: KeyObject, kid: string): string {
  const head = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }));
  const body = b64(JSON.stringify(Object.fromEntries(Object.entries(claims).filter(([, v]) => v !== undefined))));
  return `${head}.${body}.${b64(sign('sha256', Buffer.from(`${head}.${body}`), key))}`;
}

// An Access token; `email` null leaves the claim out (an Access service token).
export function token(
  email: string | null = 'sara@example.com',
  over: Record<string, unknown> = {},
  key = KEY1.priv,
  kid = 'k1',
): string {
  const now = Math.trunc(Date.now() / 1000);
  const claims = { email: email ?? undefined, aud: [AUD], iss: ISS, iat: now, nbf: now, exp: now + 600, sub: 'x' };
  return jwt({ ...claims, ...over }, key, kid);
}

// A token under another algorithm, signed (HS256) with `secret` or not at all ('none').
export function forged(alg: 'none' | 'HS256', secret = ''): string {
  const now = Math.trunc(Date.now() / 1000);
  const head = b64(JSON.stringify({ alg, typ: 'JWT', kid: 'k1' }));
  const body = b64(JSON.stringify({ email: 'sara@example.com', aud: [AUD], iss: ISS, iat: now, exp: now + 600 }));
  if (alg === 'none') return `${head}.${body}.`;
  const mac = new Bun.CryptoHasher('sha256', secret).update(`${head}.${body}`).digest();
  return `${head}.${body}.${b64(mac)}`;
}

export function emailIn(tok: string): string | undefined {
  const body = JSON.parse(Buffer.from(tok.split('.')[1] ?? '', 'base64url').toString()) as { email?: string };
  return body.email;
}

export interface ClusterOptions {
  owner?: string;
  mode?: ClusterJson['auth']['mode'];
  audience?: string;
  domain?: string;
  hub?: string;
  netbird?: Partial<ClusterJson['auth']['netbird']>; // NetBird's settings (mode netbird)
  adminOpen?: boolean; // auth.admin_open_agents
  edge?: string; // the gate's GATE_FROM: the edge's address
  cluster?: string; // the gate's GATE_CLUSTER: inside it only the edge is answered (unset: every address is)
}

export function cluster(o: ClusterOptions = {}): ClusterJson {
  const base = exampleCluster();
  const agent = (id: string, owner: string, n: number): ClusterJson['agents'][number] => ({
    ...(base.agents[0] as ClusterJson['agents'][number]),
    id,
    owner,
    upstream: `http://agent-${id}`,
    hostname: `agent-${id}`,
    path: `/srv/agentlab/agents/${id}`,
    subnet: `10.207.${n}.0/24`,
  });
  return {
    ...base,
    domain: o.domain ?? DOMAIN,
    hub_domain: o.hub ?? HUB,
    coolify_domain: COOLIFY,
    auth: {
      ...base.auth,
      mode: o.mode ?? 'cloudflare-access',
      admins: ['Admin@Example.com', 'boss@example.com'],
      admin_open_agents: o.adminOpen ?? false,
      cloudflare: { ...base.auth.cloudflare, team: TEAM, audience: o.audience ?? AUD, https: false },
      netbird: { ...base.auth.netbird, ...o.netbird },
      hub_port: 8443,
    },
    agents: [
      agent('sara', o.owner ?? 'sara@example.com', 1),
      agent('omar', 'omar@example.com', 2),
      agent('admin', 'admin@example.com', 3),
    ],
    companions: [],
  };
}

export const GATE_KEY = 'cd'.repeat(32); // the session key of the harness's gate: its pass 2 pages take only a proof under it

export const quiet: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

// The HTTPS sign-in over a secrets folder; the provider's fetches and the clock can be faked.
export function signingIn(folder: string, options: OidcOptions = {}): SessionsOidc {
  return SessionsOidcService.make(SessionsSecretsService.make(folder), quiet, options);
}

export interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  header(name: string): string;
  cookies(): string[];
}

export class Harness {
  readonly dir = mkdtempSync(join(tmpdir(), 'gate-test-'));
  readonly path = join(this.dir, 'cluster.json');
  readonly fetches: string[] = [];
  readonly asked: string[] = [];
  jwks: Record<string, unknown>[] = [KEY1.jwk];
  done: Record<string, boolean | Error> = { sara: true, omar: true, admin: true };
  // each agent's T3 (at http://agent-<id>:3773): the session cookies it takes, credentials minted, what it redeemed
  readonly t3Sessions = new Set<string>();
  readonly minted: string[] = [];
  readonly redeemed: { url: string; credential: string; userAgent: string; ip: string }[] = [];
  readonly audited: AuditEvent[] = []; // what the gate wrote to the admin audit log
  auditDown = false; // the audit log cannot be written
  clock = Date.now(); // the audit's window of "again"
  t3Down = false;
  readonly gate: Parts;
  app: Promise<FastifyInstance>; // built again by use()
  private writes = 0;

  constructor(o: ClusterOptions = {}) {
    this.write(cluster(o));
    const keys = join(this.dir, 'harness-secrets');
    mkdirSync(keys);
    writeFileSync(join(keys, 'session.key'), GATE_KEY);
    this.gate = {
      config: SessionsConfigService.make(this.path, quiet),
      keys: SessionsTokensService.make(
        quiet,
        (team) => {
          this.fetches.push(team);
          return Promise.resolve([...this.jwks]);
        },
        0,
      ),
      onboarding: SessionsOnboardingClient.make(quiet, (agent) => {
        this.asked.push(agent);
        const answer = this.done[agent];
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve(answer ?? false);
      }),
      // the agent's Accounts app, which signs a browser in to its T3 with a credential it mints itself
      pairing: (agent, upstream, browser) => {
        const mint = (): Promise<string> => {
          this.minted.push(`${agent} ${upstream}`);
          return Promise.resolve(`credential-${this.minted.length}`);
        };
        const base = `${upstream.replace(/\/+$/, '')}:${T3_PORT}`;
        return Effect.runPromise(signIn(base, browser, mint, { fetch: this.fakeT3 }));
      },
      oidc: signingIn(keys),
      netbird: SessionsNetbirdService.make(undefined, quiet),
      audit: SessionsAuditService.make(
        {
          record: (event) =>
            this.auditDown
              ? Effect.fail(new AuditUnavailable('/audit/admin-access.jsonl', new Error('read-only file system')))
              : Effect.sync(() => {
                  this.audited.push(event);
                }),
        },
        quiet,
        () => this.clock,
      ),
      edge: SessionsEdgeService.make(o.edge, parseRange(o.cluster)),
      log: quiet,
    };
    this.app = buildGate(this.gate);
  }

  // Swap parts of the gate (a sign-in, other keys) and build it again over them.
  async use(parts: Partial<Parts>): Promise<void> {
    await (await this.app).close();
    Object.assign(this.gate, parts);
    this.app = buildGate(this.gate);
  }

  // T3's browser sign-in, for the gate's /_agentlab/t3/<id>: a credential minted here works once
  private readonly fakeT3 = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input.toString();
    if (this.t3Down) return Promise.reject(new TypeError('fetch failed: connection refused'));
    const headers = new Headers(init?.headers);
    if (url.endsWith('/api/auth/session')) {
      const sent = (headers.get('cookie') ?? '').split('; ');
      return Promise.resolve(Response.json({ authenticated: sent.some((c) => this.t3Sessions.has(c)) }));
    }
    const body = typeof init?.body === 'string' ? init.body : '{}';
    const { credential } = JSON.parse(body) as { credential: string };
    if (!this.minted[Number(credential.split('-')[1]) - 1] || this.redeemed.some((r) => r.credential === credential))
      return Promise.resolve(Response.json({ reason: 'invalid_credential' }, { status: 401 }));
    this.redeemed.push({
      url,
      credential,
      userAgent: headers.get('user-agent') ?? '',
      ip: headers.get('x-forwarded-for') ?? '',
    });
    const value = `t3_session_3773_x=s${this.redeemed.length}`;
    this.t3Sessions.add(value);
    const cookie = { 'set-cookie': `${value}; Path=/; HttpOnly` };
    return Promise.resolve(Response.json({ authenticated: true }, { headers: cookie }));
  }) as typeof fetch;

  write(data: unknown, raw?: string): void {
    writeFileSync(this.path, raw ?? JSON.stringify(data));
    this.writes += 1;
    const t = Date.now() / 1000 + this.writes * 10; // a new mtime per write, however fast the test runs
    utimesSync(this.path, t, t);
  }

  async close(): Promise<void> {
    await (await this.app).close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  async http(path: string, headers: Record<string, string | undefined>, method = 'GET', from?: string): Promise<Reply> {
    const res = await (
      await this.app
    ).inject({
      method: method as 'GET',
      url: path,
      ...(from ? { remoteAddress: from } : {}), // the socket's address; the harness's default is loopback
      headers: Object.fromEntries(Object.entries(headers).filter((e): e is [string, string] => e[1] !== undefined)),
    });
    const raw = res.headers as Record<string, string | string[] | undefined>;
    return {
      status: res.statusCode,
      headers: raw,
      body: res.body,
      header: (name) => {
        const v = raw[name.toLowerCase()];
        return Array.isArray(v) ? v.join(', ') : (v ?? '');
      },
      cookies: () => {
        const v = raw['set-cookie'];
        return Array.isArray(v) ? v : v ? [v] : [];
      },
    };
  }

  // A pass 1 call; the identity is the mode's headers.
  verify(o: VerifyOptions = {}): Promise<Reply> {
    const said = o.said ?? (o.tok ? emailIn(o.tok) : undefined);
    let cookie = o.cookie;
    if (o.view) cookie = [cookie, `agentlab_view=${o.view}`].filter(Boolean).join('; ');
    return this.http(
      '/verify',
      {
        'X-Forwarded-Host': o.host ?? DOMAIN,
        'X-Forwarded-Port': o.port,
        'X-Forwarded-Uri': o.uri ?? '/',
        'X-Agentlab-Site': o.site,
        'Cf-Access-Jwt-Assertion': o.tok,
        'Cf-Access-Authenticated-User-Email': said,
        Cookie: cookie,
        'Tailscale-User-Login': o.login,
        'Remote-Email': o.remote,
        'X-Forwarded-For': o.forwardedFor,
        Accept: o.accept,
        Origin: o.origin,
      },
      o.method,
      o.from,
    );
  }

  // The agent an allowed answer names (and that it was allowed).
  async agentOf(reply: Promise<Reply>): Promise<string> {
    const r = await reply;
    if (r.status !== 200) throw new Error(`expected 200, got ${r.status}: ${r.body}`);
    return r.header('x-agentlab-agent');
  }

  // A pass 2 call as the edge makes it: the identity headers pass 1 set, with the gate's proof over them
  // (`proof` null: none, as when something else than the edge sends it).
  page(path = '/_agentlab/', o: PageOptions = {}): Promise<Reply> {
    const user = o.user === null ? undefined : (o.user ?? 'sara@example.com');
    const agent = o.agent ?? 'sara';
    const admin = o.admin ?? '0';
    const signed =
      o.proof === undefined
        ? proof(keyBytes(o.key ?? GATE_KEY), (user ?? '').trim().toLowerCase(), admin, agent)
        : (o.proof ?? undefined);
    return this.http(
      path,
      {
        Host: o.host ?? DOMAIN,
        'X-Agentlab-User': user,
        'X-Agentlab-Agent': agent,
        'X-Agentlab-Admin': admin,
        'X-Agentlab-Proof': signed,
        'X-Agentlab-Site': o.site,
        Cookie: o.cookie,
        'User-Agent': o.userAgent,
        'X-Forwarded-For': o.forwardedFor,
      },
      o.method,
      o.from,
    );
  }
}

export interface VerifyOptions {
  host?: string;
  port?: string;
  uri?: string;
  view?: string;
  site?: string;
  method?: string;
  tok?: string;
  said?: string;
  cookie?: string;
  login?: string;
  remote?: string;
  forwardedFor?: string; // X-Forwarded-For as the edge sends it (NetBird: the peer's address, last)
  accept?: string;
  from?: string; // the socket address the request comes from (default: loopback)
  origin?: string; // a browser's Origin on a WebSocket or a write
}

export interface PageOptions {
  from?: string;
  user?: string | null;
  agent?: string;
  admin?: string;
  host?: string;
  site?: string;
  method?: string;
  cookie?: string;
  userAgent?: string;
  forwardedFor?: string;
  proof?: string | null; // X-Agentlab-Proof as sent: null leaves it out; by default the gate's key signs the headers
  key?: string; // the session key that signs the default proof (a gate whose oidc has another key)
}
