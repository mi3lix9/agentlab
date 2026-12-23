// What the hub (and the gate, for onboarding) asks an agent's Accounts app on :8790: the Accounts page and its
// buttons, the agent's card, pairing and devices, the owner's env vars, the resumer's nudges and the companion records.
// Every call carries the agent's Accounts key (agentctl's <data>/secrets/accounts/<agent>.key), which only the hub and
// the gate have: the agent's companions reach :8790 too. The hub scopes each call to the agent's owner before it
// makes it.
import { Tool } from './docket-model.ts';
import { KeepaliveSave, KeepaliveView } from './keepalive.ts';
import { ModelSettings, ModelsView } from './models.ts';
import { QaKitAct, QaKits } from './qa-kits.ts';
import { z } from 'zod';
import { call, Done } from './rpc.ts';
import { fromWireSeconds, fromWireSecondsOrNull } from './wire-time.ts';

export const PORT = 8790;
export const KEY_HEADER = 'x-accounts-key';
export const KEYS_DIR = 'accounts'; // under agentlab's secrets folder: <agent>.key

export const Flow = z.object({
  key: z.string(),
  name: z.string(),
  hint: z.string(),
  mode: z.string(), // default | browser (Codex's browser sign-in)
  signedIn: z.boolean(),
  detail: z.string(), // who is signed in, e.g. "me@example.com · max"
  active: z.boolean(), // its sign-in session runs
  url: z.string(), // the link to open
  code: z.string(), // a device code to enter there
  done: z.boolean(),
  screen: z.string(), // the session's last lines
});
export type Flow = z.infer<typeof Flow>;

export const LoginState = z.object({
  active: z.boolean(), // under way: its session is open and has not finished (a finished one only shows its result)
  url: z.string(),
  finished: z.boolean(),
  ok: z.boolean(),
  screen: z.string(),
});
export type LoginState = z.infer<typeof LoginState>;

export const Connector = z.object({
  key: z.string(),
  name: z.string(),
  what: z.string(),
  added: z.boolean(),
  custom: z.boolean(),
  ready: z.boolean(),
  needsSignin: z.boolean().optional(), // it was signed in and the server turned the sign-in down: sign in again
  flow: LoginState.optional(), // while it is added
  token: z.boolean().optional(), // called with a token the owner gave, so no sign-in
  offline: z.boolean().optional(), // a token one whose address answers nothing (the computer is off, the tunnel stopped)
});
export type Connector = z.infer<typeof Connector>;

// used: 0-100; resetsAt: epoch seconds on the wire, epoch ms once pageFromWire read it; null when unknown
export const PoolWindow = z.object({ label: z.string(), used: z.number(), resetsAt: z.number().nullable() });
export type PoolWindow = z.infer<typeof PoolWindow>;

// current: the account new requests go to; problem: why it can't serve until signed in again ('' = fine); resting: why
// rotation skips it for now (near its limit, rate limited)
export const PoolAccount = z.object({
  name: z.string(),
  provider: z.enum(['claude', 'codex']),
  disabled: z.boolean(),
  current: z.boolean(),
  problem: z.string(),
  resting: z.string(),
  windows: z.array(PoolWindow),
});
export type PoolAccount = z.infer<typeof PoolAccount>;

// The agent's own account pool and its two sign-ins.
export const Pool = z.object({
  running: z.boolean(),
  routes: z.object({ claude: z.boolean(), codex: z.boolean() }),
  accounts: z.array(PoolAccount),
  flows: z.array(Flow),
});
export type Pool = z.infer<typeof Pool>;

export const Device = z.object({
  id: z.string(),
  label: z.string(),
  ip: z.string(),
  userAgent: z.string(),
  created: z.string(),
  lastSeen: z.string(),
  expires: z.string(),
  connected: z.boolean(),
  app: z.enum(['', 'phone', 'desktop']).default(''), // the T3 app it is; '' for a browser
});
export type Device = z.infer<typeof Device>;

export const Onboarding = z.object({
  done: z.boolean(), // the gate opens T3 only then
  ready: z.boolean(), // an AI sign-in is there: the owner may finish
  steps: z.array(z.object({ id: z.string(), done: z.boolean(), optional: z.boolean() })),
});
export type Onboarding = z.infer<typeof Onboarding>;

const Masked = z.object({ masked: z.string(), length: z.number().int() });

export const Page = z.object({
  agent: z.string(),
  owner: z.string(),
  notice: z.string(), // one message shown once atop the page
  keys: z.array(z.object({ label: z.string(), value: z.string() })), // the keys a sign-in session can be sent
  ai: z.array(Flow),
  github: Flow.extend({ mcpReady: z.boolean() }),
  tools: z.array(Flow),
  connectors: z.array(Connector),
  pool: Pool,
  devices: z.array(Device),
  onboarding: Onboarding,
  env: z.record(z.string(), Masked),
  browserUp: z.boolean(),
  codeMode: z.boolean(),
  claudeaiConnectors: z.boolean(), // Claude Code lists the owner's claude.ai account connectors
  // detail: what the index is doing; notIndexed: the repositories whose build failed, and why
  codeIndex: z.object({
    on: z.boolean(),
    detail: z.string(),
    paused: z.string().optional(), // why no build runs at all (a missing program), and how it gets fixed
    notIndexed: z.array(z.object({ name: z.string(), why: z.string() })),
    updated: z.number().optional(), // epoch seconds of the newest index
  }),
});
export type Page = z.infer<typeof Page>;

export const CodeIndexHealth = z.object({
  on: z.boolean(),
  version: z.string().nullable(), // what `codebase-memory-mcp --version` printed; null when it is missing or does not run
  projects: z.number().int(), // T3 projects with a repository
  indexed: z.number().int(),
  building: z.number().int(),
  queued: z.number().int(),
  notIndexed: z.number().int(), // its build failed or ran out of memory
  paused: z.string().nullable(), // why no build runs at all (a missing program), or null
  attention: z.object({ title: z.string(), detail: z.string() }).nullable(), // what the owner can act on, or null
});
export type CodeIndexHealth = z.infer<typeof CodeIndexHealth>;

// What the hub shows on the agent's card; anyone who sees the agent sees this (no names of what it works on).
export const Summary = z.object({
  agent: z.string(),
  owner: z.string(),
  accounts: z.record(z.string(), z.object({ signedIn: z.boolean(), detail: z.string(), active: z.boolean() })),
  connectors: z.record(
    z.string(),
    z.object({ name: z.string(), added: z.boolean(), signedIn: z.boolean(), needsSignin: z.boolean().optional() }),
  ),
  onboarded: z.boolean(),
  resources: z.object({
    usedMB: z.number().nullable(),
    limitMB: z.number().nullable(),
    running: z.array(z.string()), // heavy jobs the host throttle runs now
    waiting: z.array(z.string()),
    paused: z.number().int(),
  }),
  browserUp: z.boolean(),
  t3Update: z.object({ installed: z.string(), running: z.string(), since: z.number() }).nullable(),
  // T3 Connect (T3's cloud relay, which skips the gate): on now, whether the cluster allows it, and how many of its
  // devices were revoked; null before the agent's watch reported (default: an agent on an image from before it)
  t3Connect: z.object({ on: z.boolean(), allowed: z.boolean(), revoked: z.number().int() }).nullable().default(null),
  // its CLIs' updates that failed their check and were rolled back (default: an agent on an image from before them)
  toolsHeld: z
    .array(
      z.object({ label: z.string(), version: z.string(), previous: z.string(), check: z.string(), at: z.number() }),
    )
    .default([]),
  // the code index in counts only (no project names): agentctl checks it after an update, the hub shows `attention`
  // as the code index's one Needs you item (default: an agent from before it)
  codeIndex: CodeIndexHealth.nullable().default(null),
});
export type Summary = z.infer<typeof Summary>;

// A chat a usage limit stopped and its "continue", read from its resume job: scheduled (delayed), sent, dropped (the
// chat went on some other way first, or was settled: note says how), failed (T3 refused; tried again), gave_up (out of
// tries), cancelled (the owner said not to continue it; its run is never nudged again).
export const NUDGE_STATES = ['scheduled', 'sent', 'failed', 'dropped', 'gave_up', 'cancelled'] as const;
export type NudgeState = (typeof NUDGE_STATES)[number];
export const Nudge = z.object({
  run: z.string(),
  thread: z.string(),
  title: z.string(),
  stopped: z.number(), // epoch seconds
  resets_at: z.number().nullable(),
  due: z.number(),
  state: z.enum(NUDGE_STATES),
  at: z.number(), // when it last changed
  tries: z.number().int(),
  note: z.string(),
  by: z.enum(['schedule', 'hub']),
});
export type Nudge = z.infer<typeof Nudge>;

// This wire says epoch seconds (a pool window's reset, the code index's update, the t3 update's `since`, a held tool's
// `at`, a nudge's times); the hub turns them into epoch ms where it reads them (wire-time.ts).
export const pageFromWire = (p: Page): Page => ({
  ...p,
  pool: {
    ...p.pool,
    accounts: p.pool.accounts.map((a) => ({
      ...a,
      windows: a.windows.map((w) => ({ ...w, resetsAt: fromWireSecondsOrNull(w.resetsAt) })),
    })),
  },
  codeIndex: {
    ...p.codeIndex,
    ...(p.codeIndex.updated === undefined ? {} : { updated: fromWireSeconds(p.codeIndex.updated) }),
  },
});

export const summaryFromWire = (s: Summary): Summary => ({
  ...s,
  t3Update: s.t3Update && { ...s.t3Update, since: fromWireSeconds(s.t3Update.since) },
  toolsHeld: s.toolsHeld.map((t) => ({ ...t, at: fromWireSeconds(t.at) })),
});

export const nudgeFromWire = (n: Nudge): Nudge => ({
  ...n,
  stopped: fromWireSeconds(n.stopped),
  resets_at: fromWireSecondsOrNull(n.resets_at),
  due: fromWireSeconds(n.due),
  at: fromWireSeconds(n.at),
});

// A companion as the owner keeps it on this agent: its role and prompt stay here, its handle and tools are what the
// Docket service knows of it. container: its chat-app bot on the cluster ('' : only T3 chats, asked by @mention).
export const MODELS = ['default', 'fast'] as const;
export const Companion = z.object({
  id: z.string(),
  name: z.string(),
  handle: z.string(),
  role: z.string(),
  prompt: z.string(),
  model: z.enum(MODELS),
  tools: z.array(Tool),
  connectors: z.array(z.string()),
  color: z.string(),
  container: z.string(),
  created: z.number(),
});
export type Companion = z.infer<typeof Companion>;

export const CompanionInput = z.object({
  id: z.string().optional(), // absent: a new one
  name: z.string().optional(),
  handle: z.string().optional(),
  role: z.string().optional(),
  prompt: z.string().optional(),
  model: z.string().optional(),
  tools: z.array(z.string()).optional(),
  connectors: z.array(z.string()).optional(),
  color: z.string().optional(),
  container: z.string().optional(),
});

export const Companions = z.object({
  companions: z.array(Companion),
  connectors: z.array(z.object({ name: z.string(), what: z.string() })), // the agent's, which a companion may be given
  own: z.array(Tool), // the Docket tools of the agent's own chats
});

// What the hub's GET /api/agents/:agent/companions answers: the agent's reply with each companion's bot's chat apps
// added (the hub knows them from the cluster; [] when it has no bot).
export const AgentCompanions = Companions.extend({
  companions: z.array(Companion.extend({ apps: z.array(z.string()) })),
});
export type AgentCompanions = z.infer<typeof AgentCompanions>;
export type AgentCompanion = AgentCompanions['companions'][number];

const Message = z.object({ message: z.string() }); // '' when it simply worked

// A pairing link for a browser or the T3 app, or why none can be made.
export const PairLink = z.discriminatedUnion('available', [
  z.object({
    available: z.literal(true),
    kind: z.enum(['browser', 'app']),
    url: z.string(),
    token: z.string(),
    expires: z.string(),
    id: z.string(),
  }),
  z.object({ available: z.literal(false), reason: z.string() }),
]);
export type PairLink = z.infer<typeof PairLink>;

export const accounts = {
  page: call({ method: 'GET', path: '/api/page', input: z.object({}), output: Page }),
  // a button on the page: sign-ins (action start|send|key|stop|logout, p the flow), connectors (mcp-*), the pool
  // (pool-*), the GitHub token, code mode, the code index; an unknown action or target is a 400
  act: call({
    method: 'POST',
    path: '/api/act',
    input: z.looseObject({ action: z.string(), p: z.string().default('') }),
    output: Message,
  }),
  // one sign-in's state (p: a sign-in flow, or mcp-<connector>)
  state: call({
    method: 'GET',
    path: '/api/state',
    input: z.object({ p: z.string() }),
    output: z.union([Flow, LoginState]),
  }),
  summary: call({ method: 'GET', path: '/api/summary', input: z.object({}), output: Summary }),
  // the owner's repositories with their QA kits, and Make or Stop on one (message: '' when done, else why not)
  qaKits: call({ method: 'GET', path: '/api/qa-kits', input: z.object({}), output: QaKits }),
  qaKitAct: call({ method: 'POST', path: '/api/qa-kits', input: QaKitAct, output: Message }),
  onboarding: call({ method: 'GET', path: '/api/onboarding', input: z.object({}), output: Onboarding }),
  // 409 until an AI sign-in is there
  finishOnboarding: call({ method: 'POST', path: '/api/onboarding/finish', input: z.object({}), output: Onboarding }),
  devices: call({
    method: 'GET',
    path: '/api/devices',
    input: z.object({}),
    output: z.object({ devices: z.array(Device) }),
  }),
  revokeDevice: call({
    method: 'POST',
    path: '/api/devices/revoke',
    input: z.object({ id: z.string() }),
    output: Done,
  }),
  // host: the host the hub page was opened at (used when T3 is published on a port)
  pair: call({
    method: 'POST',
    path: '/api/pair',
    input: z.object({ kind: z.enum(['browser', 'app']), label: z.string().default(''), host: z.string().default('') }),
    output: PairLink,
  }),
  // A browser's sign-in to T3's web app (the gate's "Open T3"): T3's Set-Cookie for a browser paired now, [] when it
  // is signed in already or T3 can't be asked. Accounts mints the one-time credential and redeems it on localhost.
  browserSession: call({
    method: 'POST',
    path: '/api/browser-session',
    input: z.object({ cookie: z.string().default(''), userAgent: z.string().default(''), ip: z.string().default('') }),
    output: z.object({ cookies: z.array(z.string()) }),
  }),
  // what each model tier runs on, on the agent's own provider, and the owner's model settings
  models: call({ method: 'GET', path: '/api/models', input: z.object({}), output: ModelsView }),
  // the owner's model settings, saved whole (Token efficiency mode, what each kind of work uses, the pinned tiers)
  saveModels: call({ method: 'POST', path: '/api/models', input: ModelSettings, output: ModelsView }),
  // keeping each signed-in provider's usage window running (off unless the owner turns it on), and the switch saved
  keepalive: call({ method: 'GET', path: '/api/keepalive', input: z.object({}), output: KeepaliveView }),
  saveKeepalive: call({ method: 'POST', path: '/api/keepalive', input: KeepaliveSave, output: KeepaliveView }),
  nudges: call({
    method: 'GET',
    path: '/api/nudges',
    input: z.object({}),
    output: z.object({ nudges: z.array(Nudge) }),
  }),
  // a scheduled or failed nudge sent at once; 409 when nothing waits there or T3 refused it
  nudgeNow: call({
    method: 'POST',
    path: '/api/nudges/now',
    input: z.object({ run: z.string().min(1) }),
    output: Done,
  }),
  // every scheduled or failed nudge sent at once: how many chats continued, why each other one did not, and those
  // left alone because their chat is settled
  nudgeAll: call({
    method: 'POST',
    path: '/api/nudges/all',
    input: z.object({}),
    output: z.object({
      continued: z.number().int(),
      refused: z.array(z.object({ run: z.string(), title: z.string(), why: z.string() })),
      settled: z.array(z.object({ run: z.string(), title: z.string(), why: z.string() })).default([]),
    }),
  }),
  // a scheduled or failed nudge cancelled: its job removed, its run never nudged again; 409 when nothing waits there
  nudgeCancel: call({
    method: 'POST',
    path: '/api/nudges/cancel',
    input: z.object({ run: z.string().min(1) }),
    output: Done,
  }),
  // a cancelled nudge scheduled again (the hub's Undo); 409 when it isn't cancelled
  nudgeRestore: call({
    method: 'POST',
    path: '/api/nudges/restore',
    input: z.object({ run: z.string().min(1) }),
    output: Done,
  }),
  envValue: call({
    method: 'GET',
    path: '/api/env/value',
    input: z.object({ k: z.string() }),
    output: z.object({ key: z.string(), value: z.string().nullable() }),
  }),
  // each answers the errors found (a set with errors is a 400) and how many variables there are now
  envSet: call({
    method: 'POST',
    path: '/api/env/set',
    input: z.object({ key: z.string(), value: z.string().default('') }),
    output: z.object({ errors: z.array(z.string()), count: z.number().int() }),
  }),
  envDelete: call({
    method: 'POST',
    path: '/api/env/delete',
    input: z.object({ key: z.string() }),
    output: z.object({ errors: z.array(z.string()), count: z.number().int() }),
  }),
  envImport: call({
    method: 'POST',
    path: '/api/env/import',
    input: z.object({ text: z.string() }),
    output: z.object({ errors: z.array(z.string()), count: z.number().int() }),
  }),
  companions: call({ method: 'GET', path: '/api/companions', input: z.object({}), output: Companions }),
  // add or change one (the hub, the `companion` command and the /companion skill all edit this record)
  saveCompanion: call({ method: 'POST', path: '/api/companions/save', input: CompanionInput, output: Companion }),
  deleteCompanion: call({
    method: 'POST',
    path: '/api/companions/delete',
    input: z.object({ id: z.string().min(1) }),
    output: Done,
  }),
  // the Docket tools (and, for a companion, the agent's connectors) of one companion, or of the agent's own chats
  setTools: call({
    method: 'POST',
    path: '/api/companions/tools',
    input: z.object({
      companion: z.string().min(1), // its id or handle, or 'agent' for the agent's own chats
      tools: z.array(z.string()).optional(),
      connectors: z.array(z.string()).optional(),
    }),
    output: Done,
  }),
} as const;
