// A hub over a fresh copy of the example data (fixtures.ts) with fake upstreams (fake.ts) and an in-memory queue: what
// the tests drive, through its HTTP server (Fastify's inject) or its parts directly.
import type { JobView } from '@agentlab/core/jobs';
import type { Logger } from '@agentlab/platform/log';
import { keyBytes, LOCAL, proof, viewerOf, type Viewer } from '@agentlab/platform/auth';
import { setDefaultTimeout } from 'bun:test';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit, Scope, type Layer } from 'effect';
import type { Ctx, View, ViewServices } from '#backend/src/features/display/index.ts';
import { NotQueued, Refusal } from '#backend/src/core/answer.ts';
import { readEnv, type Env } from '#backend/src/core/hub-env.ts';
import { assemble, type Hub, type Parts } from '#backend/src/entry/hub.ts';
import type { DocketApi } from '#backend/src/features/inbox/index.ts';
import { HOLD_MS, type Background, type Whose } from '#backend/src/features/jobs/index.ts';
import type { Ping, PushSentService, PushService, WebPushData } from '#backend/src/features/push/index.ts';
import type { HubAsk } from '#backend/src/features/companions/asks.client.ts';
import { AGENT_URL, DOCKET_URL, Upstream } from './fake.ts';
import { makeFixtures } from './fixtures.ts';

// a fresh hub takes a second or more on a busy machine, which the 5 s default leaves too little room for
setDefaultTimeout(30_000);

export const GATE_KEY_TEXT = 'ab'.repeat(32); // the gate's session.key (HUB_GATE_KEY)
export const GATE_KEY = keyBytes(GATE_KEY_TEXT);
export const COMPANION_URL = 'http://companions/{name}';

// What the hub handed its queue, kept in memory: asks, held approvals, pushes.
export class MemoryBackground implements Background {
  asks: [string, HubAsk][] = [];
  held = new Map<string, string>(); // companion|decision -> companion
  pushes: WebPushData[] = [];
  pings: Ping[] = [];
  failed: Record<string, JobView[]> = {};

  webPush(data: WebPushData): Promise<void> {
    this.pushes.push(data);
    return Promise.resolve();
  }

  bark(p: Ping): Promise<void> {
    this.pings.push(p);
    return Promise.resolve();
  }

  refusing = ''; // the companion takes every ask and refuses it, saying why (the tap shows the reason)

  down = false; // the hub's queue is down: nothing can be queued

  ask(companion: string, ask: HubAsk): Promise<void> {
    if (this.down) return Promise.reject(new NotQueued('the queue is down'));
    this.asks.push([companion, ask]);
    return this.refusing ? Promise.reject(new Refusal(this.refusing)) : Promise.resolve();
  }

  unreachable = false; // the companion does not take a stop within the tap's wait

  stop(companion: string, task: string): Promise<boolean> {
    if (this.down) return Promise.reject(new NotQueued('the queue is down'));
    this.asks.push([companion, { type: 'stop', task }]);
    return this.refusing ? Promise.reject(new Refusal(this.refusing)) : Promise.resolve(!this.unreachable);
  }

  hold(companion: string, decision: string): Promise<number> {
    if (this.down) return Promise.reject(new NotQueued('the queue is down'));
    this.held.set(`${companion}|${decision}`, companion);
    return Promise.resolve(HOLD_MS);
  }

  unhold(companion: string, decision: string): Promise<boolean> {
    return Promise.resolve(this.held.delete(`${companion}|${decision}`));
  }

  failedAsks(companion: string): Promise<JobView[]> {
    return Promise.resolve(this.failed[companion] ?? []);
  }

  againAsk(companion: string, id: string, act: 'retry' | 'dismiss'): Promise<boolean> {
    const list = this.failed[companion] ?? [];
    const found = list.some((j) => j.id === id);
    if (found && act === 'dismiss') this.failed[companion] = list.filter((j) => j.id !== id);
    return Promise.resolve(found);
  }

  readonly jobsApi = null; // the hub's own queues need Valkey: the Jobs page tests use the stacks' fakes

  whose(): Promise<Whose> {
    return Promise.resolve({});
  }
}

// The hub's services as the tests call them, with what a test closes and reads besides.
export type TestServices = ViewServices & {
  readonly hub: Hub;
  readonly docket: DocketApi;
  readonly publishedDocket: DocketApi | null;
  readonly pushLayer: Layer.Layer<PushService | PushSentService>;
  close(): void; // hub.db
};

// A hub made in its own scope, which `close` ends.
export function startHub(env: Env, parts: Parts): TestServices {
  const scope = Effect.runSync(Scope.make());
  const hub = Effect.runSync(Scope.provide(assemble(env, parts), scope));
  return {
    ...hub.services,
    hub,
    docket: hub.docket.main,
    publishedDocket: hub.docket.published,
    pushLayer: hub.pushed,
    close: () => {
      Effect.runSync(Scope.close(scope, Exit.void));
    },
  };
}

export interface TestHub {
  root: string;
  env: Env;
  hub: TestServices;
  up: Upstream;
  background: MemoryBackground;
  logged: string[]; // the hub's error lines
  app: FastifyInstance;
  internal: FastifyInstance;
}

export function testEnv(root: string, more: Record<string, string> = {}): Env {
  return readEnv({
    HUB_CONFIG: join(root, 'cluster.json'),
    HUB_AGENT_URL: AGENT_URL,
    HUB_DOCKET_URL: DOCKET_URL,
    HUB_COMPANION_URL: COMPANION_URL,
    HUB_HOST_SOCKET: join(root, 'host.sock'),
    HUB_GATE_KEY: join(root, 'gate-session.key'),
    HUB_STATIC: join(root, 'static'),
    RENDERED_DIR: join(root, 'rendered'),
    COMPANIONS_DIR: join(root, 'companions'),
    SECRETS_DIR: join(root, 'secrets'),
    NOTIFY_DATA: join(root, 'data'),
    AGENTS_DIR: join(root, 'agents'),
    HUB_ALLOW_NONE: '1',
    BARK_URL: 'http://bark',
    ...more,
  });
}

// A hub over its own copy of the example data; `more` sets environment variables.
export function testHub(more: Record<string, string> = {}): TestHub {
  const root = mkdtempSync(join(tmpdir(), 'hub-test-'));
  makeFixtures(root);
  writeFileSync(join(root, 'gate-session.key'), GATE_KEY_TEXT);
  const env = testEnv(root, more);
  const up = new Upstream();
  up.agentsRoot = join(root, 'agents');
  up.companionsRoot = join(root, 'companions');
  const background = new MemoryBackground();
  const logged: string[] = [];
  const silent: Logger = {
    info: () => {},
    warn: () => {},
    error: (...parts) => {
      logged.push(parts.map(String).join(' '));
    },
  };
  const hub = startHub(env, { background, fetch: up.fetch, log: silent });
  const made = { root, env, hub, up, background, logged, app: hub.hub.server(), internal: hub.hub.internal() };
  open.push(made);
  while (open.length > OPEN_HUBS) retire(open.shift());
  return made;
}

const OPEN_HUBS = 8; // a hub of an earlier test is closed (hub.db, its folder) once this many are newer
const open: TestHub[] = [];

function retire(old: TestHub | undefined): void {
  if (!old) return;
  void old.app.close();
  void old.internal.close();
  old.hub.close();
  rmSync(old.root, { recursive: true, force: true });
}

// The headers the gate sends after a sign-in: who, and its proof over them (it lowercases the email).
export function proved(user = 'admin@example.com', admin = '0', agent = ''): Record<string, string> {
  return {
    'x-agentlab-user': user,
    'x-agentlab-admin': admin,
    'x-agentlab-agent': agent,
    'x-agentlab-proof': proof(GATE_KEY, user.trim().toLowerCase(), admin, agent),
  };
}

// A screen's view as this person (LOCAL: the admin with no sign-in, as in auth.mode "none").
export function viewAs(t: TestHub, email = ''): View {
  const cluster = t.hub.cluster();
  const viewer: Viewer = email ? viewerOf(cluster, email) : LOCAL;
  const ctx: Ctx = { cluster, viewer, host: '', display: t.hub.display.load() };
  return { services: t.hub, ctx, identity: email ? proved(email) : {}, from: '', docket: t.hub.docket };
}

export interface Answer {
  status: number;
  json: unknown;
  headers: Record<string, string | string[] | number | undefined>;
  body: string;
}

async function ask(
  t: TestHub,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const res = await t.app.inject({
    method,
    url: path,
    headers: {
      host: 'hub.example.com',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  let json: unknown;
  try {
    json = JSON.parse(res.body);
  } catch {
    json = undefined;
  }
  return { status: res.statusCode, json, headers: res.headers, body: res.body };
}

export function get(t: TestHub, path: string, headers: Record<string, string> = {}): Promise<Answer> {
  return ask(t, 'GET', path, undefined, headers);
}

export function post(
  t: TestHub,
  path: string,
  body: unknown = {},
  headers: Record<string, string> = {},
): Promise<Answer> {
  return ask(t, 'POST', path, body, headers);
}

// Why the promise was refused; it throws when it was not.
export async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('it was not refused');
}

// The example data's T3 folder of an agent, which its fake Accounts app reads.
export function t3Userdata(t: TestHub, agent: string): string {
  return join(t.root, 'agents', agent, 'home', '.t3', 'userdata');
}

export function t3Db(t: TestHub, agent: string): string {
  return join(t3Userdata(t, agent), 'statev2.sqlite');
}

// Changes cluster.json (the hub re-reads it when it changes).
export function editCluster(t: TestHub, change: (conf: Record<string, unknown>) => void): void {
  const path = t.env.config;
  const conf = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  change(conf);
  writeFileSync(path, JSON.stringify(conf));
  const later = new Date(Date.now() + 1000 + Math.random() * 1000); // a new mtime even within the same second
  utimesSync(path, later, later);
}

// Sets the sign-in mode.
export function useMode(t: TestHub, mode: string): void {
  editCluster(t, (conf) => {
    const auth = conf['auth'] as Record<string, unknown>;
    auth['mode'] = mode;
    auth['cloudflare'] = { ...(auth['cloudflare'] as object), team: 'example', audience: 'aud-example' };
  });
}
