// cluster.toml -> the resolved cluster (cluster.json plus agentctl's own keys); validation is strict and names the
// exact key. agentctl owns this file: it is the only writer of cluster.json.
import { CHAT_APPS, isChatApp, type ChatApp } from './chat-apps.ts';
import { COMPANION_NAME, EMAIL, ID, LABEL, RESERVED } from './names.ts';
import { patternProblems, zoneFor } from './public.ts';
import type { Agent, ClusterJson, Companion } from './schema.ts';

type Table = Record<string, unknown>;

export type Filesystem = 'btrfs' | 'ext4';
export type TunnelProtocol = 'auto' | 'http2' | 'quic';
export type AuthMode = ClusterJson['auth']['mode'];
export type Ingress = ClusterJson['auth']['ingress'];

export interface Bark {
  url: string;
  public: string;
  port: number; // agentlab runs its own Bark server on this host port; 0: none
  hostname: string; // its private name over the tunnel (network = "private"), no gate; '' otherwise
}

// The resolved cluster.toml: cluster.json plus agentctl's own keys (PRIVATE), which never leave the host.
export interface ClusterConfig extends ClusterJson {
  bark: Bark;
  seed: string[];
  cloudflare: {
    account_id: string;
    zone: string;
    api_token_file: string;
    acme_token_file: string;
    login_method: string;
    client_session: string;
    protocol: TunnelProtocol;
  };
  coolify: { url: string; token_file: string; project: string };
  auto_reply: {
    apps: ChatApp[];
    provider: AutoReplyProvider;
    model: string;
    threshold: number;
    key_file: string;
    base_url: string;
  };
  images: { registry: string; tag: string };
  tinyauth: { domain: string; google_client_id_file: string; google_client_secret_file: string; image: string };
  person_sizes: Record<string, string>; // owner email -> size
  host_agent: HostAgentCfg;
  wsl: WslCfg;
}

// On WSL: what agentlab's Windows boot task and freeze watchdog do (agentctl's wslhost.ts).
export interface WslCfg {
  watchdog: boolean; // the freeze watchdog, installed with [cluster] wsl_autostart
  vhds: string[]; // Windows paths of disks attached (--bare) before the distro starts
  mounts: string[]; // Linux mount points the boot task mounts and checks once the distro is up
  retire_tasks: string[]; // hand-made Windows tasks agentlab's replace ('\Folder\Name'), removed once agentlab's run
  retire_files: string[]; // hand-made scripts kept as <name>.retired (a retired task's -File script goes too)
}

// T3 Code with Claude Code and Codex as root on the host, for admins (agentctl's hostagent.ts).
export interface HostAgentCfg {
  enabled: boolean;
  port: number; // T3's port on the host
  address: string; // the address T3 listens on
  home: string; // its HOME: tools, sign-ins, T3's data
  workspace: string;
  model: string; // T3's default model for new chats ('' leaves T3's own)
  runtime_mode: HostAgentRuntimeMode; // T3's default runtime mode; never full access
  thread_mode: 'local' | 'worktree'; // where T3 runs a new chat: in the project folder, or a worktree of it
  projects: HostAgentProject[]; // T3 projects it starts with
  context: string; // a file its Claude Code and Codex read at the start of every session ('' for none)
  cpu_weight: number; // its systemd CPUWeight in agentlab.slice (the default, an agent's, is 100)
}

export const HOST_AGENT_RUNTIME_MODES = ['approval-required', 'auto-accept-edits', 'auto'] as const;
export type HostAgentRuntimeMode = (typeof HOST_AGENT_RUNTIME_MODES)[number];

export interface HostAgentProject {
  name: string;
  path: string;
}

// How cluster.json lists the host agent when it is on: like an agent of the first admin's, so only admins see it.
export interface HostAgentJson {
  id: string;
  owner: string;
  upstream: string;
  publish: { t3: number };
  host: true;
}

// <data>/state/companions.json: entries are companions plus created_at, unchecked until fromState
export interface CompanionState {
  companions: Table[];
  seeded: string[];
}

export class ConfigProblems extends Error {}

export const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
export const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export const TINYAUTH_IMAGE = 'ghcr.io/tinyauthapp/tinyauth:v5.1.3'; // the oldest safe: CVE-2026-77560, GHSA-r27r-rr9v-vv37
export const COLORS = ['green', 'pink', 'violet', 'amber', 'sky', 'red', 'teal', 'indigo'] as const; // hub/web hues.ts
export const PUBLISHABLE = ['t3', 'accounts', 'browser', 'terminal', 'files'] as const;
export const AUTO_REPLY_PROVIDERS = ['typesafe', 'openrouter', 'openai', 'gemini', 'ollaya'] as const;
export type AutoReplyProvider = (typeof AUTO_REPLY_PROVIDERS)[number];
export const AUTO_REPLY_MODELS: Record<AutoReplyProvider, string> = {
  typesafe: 'jev-latest',
  openrouter: '~typesafe/jev-latest',
  openai: 'gpt-6-luna',
  gemini: 'gemini-decision-1',
  ollaya: 'laya:latest',
};
export const PRIVATE = [
  'cloudflare',
  'coolify',
  'auto_reply',
  'images',
  'tinyauth',
  'person_sizes',
  'seed',
  'bark',
  'host_agent',
  'wsl',
] as const;
export const HOST_AGENT_ID = 'host'; // how the hub knows the host agent
export const HOST_AGENT_ADDRESS = '10.207.0.1'; // the host on agentlab-edge: its Accounts app listens there
const SUBNET = (n: number): string => `10.207.${n}.0/24`; // agent n's network; 10.207.0.0/24 is the edge's
const PROJECT = /^[a-z0-9][a-z0-9_-]*$/; // what Docker Compose accepts as a project name
const AGENT_KEYS = new Set(['id', 'owner', 'memory', 'cpus', 'publish', 'hostname', 'image', 'color']);
const COMPANION_KEYS = new Set(['name', 'agent', 'apps', 'display_name']);

const MODES: Record<AuthMode, [Ingress, Ingress[]]> = {
  'cloudflare-access': ['cloudflared', ['cloudflared']],
  tailscale: ['tailscale', ['tailscale']],
  tinyauth: ['public', ['public', 'cloudflared']],
  none: ['loopback', ['loopback']],
};

// section -> {key: default}; null = required
export const SCHEMA: Record<string, Record<string, unknown>> = {
  cluster: {
    name: null,
    domain: null,
    hub_domain: '',
    coolify_domain: '',
    pair_domain: '',
    short_host: '', // '' finds it: the first part of a MagicDNS domain, when this machine resolves it
    timezone: 'UTC',
    data: '/srv/agentlab',
    deploy: 'compose',
    isolation: 'sysbox',
    publish_address: '127.0.0.1',
    wsl_autostart: true,
  },
  hub: {
    publish: 0,
    extra_stacks: [],
    bark_port: 0,
    bark_url: '',
    bark_public: '',
    bark_hostname: '',
    extra_secrets: '',
    extra_secrets_map: '',
    extra_secrets_label: 'Other secrets',
  },
  auth: {
    mode: 'cloudflare-access',
    ingress: '',
    admins: null,
    allow_domains: [],
    hub_port: 8443,
    cloudflare: {},
    tinyauth: {},
  },
  'auth.cloudflare': {
    team: '',
    audience: '',
    login_method: '',
    network: 'private',
    require_warp: false,
    client_session: '24h',
    https: false,
  },
  'auth.tinyauth': {
    domain: '',
    google_client_id_file: '',
    google_client_secret_file: '',
    image: '', // '' runs agentlab's pin (versions.json), which the dependency upgrade keeps current
  },
  defaults: { memory: '12g', cpus: 4 },
  storage: {
    mode: 'shared',
    pool_size: '',
    pool_image: '',
    person_size: '80G',
    person_sizes: {},
    host_reserve: '15%',
    filesystem: 'btrfs',
  },
  limits: { total_memory: '96g', host_reserve: 'auto', throttle_io_psi_max: 25 },
  android: { enabled: false, system_image: 'system-images;android-35;google_apis;x86_64' },
  backups: { enabled: true, keep_days: 14, time: '03:30' },
  alerts: { watchdog_log: '' }, // '' : no out-of-band watchdog log to report firings from
  cloudflare: { account_id: '', zone: '', api_token_file: '', acme_token_file: '', protocol: 'http2' },
  coolify: { url: 'http://127.0.0.1:8000', token_file: '', project: 'agentlab' },
  auto_reply: { apps: [], provider: 'typesafe', model: '', threshold: 0.6, key_file: '', base_url: '' },
  images: { registry: '', tag: 'latest' },
  updates: {
    agentlab: 'off',
    time: '04:30',
    branch: 'main',
    agent_tools_hours: 6,
    wait_hours: 4,
    on_busy: 'defer',
    deps_git_home: '',
  },
  companion_policy: { self_service: true, max_per_agent: 0 }, // 0 = no cap
  host_agent: {
    enabled: false,
    port: 0,
    address: '',
    model: '',
    runtime_mode: 'auto',
    thread_mode: 'local',
    projects: [],
    context: '',
    cpu_weight: 50,
  },
  wsl: { watchdog: true, vhds: [], mounts: [], retire_tasks: [], retire_files: [] },
  public: { enabled: false, zone: '', hostname: '' },
};
const SECTIONS = new Set([
  'cluster',
  'hub',
  'auth',
  'defaults',
  'storage',
  'limits',
  'android',
  'backups',
  'alerts',
  'cloudflare',
  'coolify',
  'images',
  'updates',
  'companion_policy',
  'auto_reply',
  'host_agent',
  'wsl',
  'public',
  'agents',
  'companions',
]);

const SIZE = /^(\d+(?:\.\d+)?)([kmgt]?)b?$/i;
const UNITS: Record<string, number> = { '': 1, k: 2 ** 10, m: 2 ** 20, g: 2 ** 30, t: 2 ** 40 };

// '12g', '60G', '512m' -> bytes; throws on anything else
export function sizeBytes(text: unknown): number {
  const m = SIZE.exec(String(text).trim());
  if (!m) throw new Error(`not a size: ${repr(text)} (use e.g. 12g or 60G)`);
  return Math.floor(Number(m[1]) * (UNITS[(m[2] ?? '').toLowerCase()] ?? 1));
}

export function gb(text: unknown): number {
  return Math.round((sizeBytes(text) / 2 ** 30) * 10) / 10;
}

// Python's repr of a string or value, as the messages have always quoted it
export function repr(value: unknown): string {
  if (typeof value === 'string') return value.includes("'") && !value.includes('"') ? `"${value}"` : `'${value}'`;
  if (value === undefined || value === null) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'number') return String(value);
  return JSON.stringify(value);
}

function isTable(v: unknown): v is Table {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function str(v: unknown): string {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

// A companion's single chat app (`app`, earlier `kind`) became its list `apps`.
const ONE_APP = /^(\s*)(?:app|kind)(\s*)=(\s*)"([a-z]+)"/;

// cluster.toml with keys from older agentlab versions renamed (comments and layout kept)
export function migrateToml(text: string): string {
  const out: string[] = [];
  let table = '';
  for (const line of text.split(/(?<=\n)/)) {
    if (line.trimStart().startsWith('[')) table = line.trim();
    const m = table === '[[companions]]' ? ONE_APP.exec(line) : null;
    out.push(m ? `${m[1]}apps${m[2]}=${m[3]}["${m[4]}"]${line.slice(m[0].length)}` : line);
  }
  return out.join('');
}

// {agent id: n} from the last cluster.json, so an agent keeps its subnet
export function previousSubnets(clusterJson: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  const agents = isTable(clusterJson) && Array.isArray(clusterJson['agents']) ? clusterJson['agents'] : [];
  for (const a of agents) {
    if (!isTable(a)) continue;
    const m = /^10\.207\.(\d+)\.0\/24$/.exec(str(a['subnet']));
    if (m && a['id']) out[str(a['id'])] = Number(m[1]);
  }
  return out;
}

function section(given: unknown, name: string, problems: string[]): Table {
  const label = `[${name}]`;
  let table: Table = {};
  if (isTable(given)) table = given;
  else problems.push(`${label} must be a table`);
  const schema = SCHEMA[name] ?? {};
  const out: Table = {};
  for (const [key, def] of Object.entries(schema)) {
    if (key in table) out[key] = table[key];
    else if (def === null) problems.push(`${label} ${key} is required`);
    else out[key] = structuredClone(def);
  }
  for (const k of Object.keys(table)) if (!(k in schema)) problems.push(`${label} unknown key ${repr(k)}`);
  return out;
}

function size(value: unknown, where: string, problems: string[]): string {
  try {
    sizeBytes(value);
  } catch (error) {
    problems.push(`${where}: ${(error as Error).message}`);
    return str(value);
  }
  const s = str(value).toLowerCase();
  return s.endsWith('b') ? s.slice(0, -1) : s;
}

// A share ("15%") or a size ("4g") kept back for the host
function reserve(value: unknown, where: string, problems: string[]): string {
  const r = str(value).trim();
  if (r.endsWith('%')) {
    const n = r.slice(0, -1);
    if (!/^\d+$/.test(n) || Number(n) >= 100) problems.push(`${where}: a percentage must be 0% to 99%`);
    return r;
  }
  return size(r, where, problems);
}

// The RAM [limits] host_reserve "auto" keeps for the host at least: room for what else it runs (media, Coolify)
export const MIN_HOST_RESERVE = 8 * 2 ** 30;

export function reserved(reserveText: string, total: number): number {
  if (reserveText === 'auto') return Math.max(reserved('15%', total), MIN_HOST_RESERVE);
  return reserveText.endsWith('%')
    ? Math.floor((total * Number(reserveText.slice(0, -1))) / 100)
    : sizeBytes(reserveText);
}

// [limits] total_memory; "auto" is this host's RAM minus host_reserve ("auto": 15% of it, at least 8 GiB)
function totalMemory(limits: Table, problems: string[], ramBytes: () => number): string {
  const given = str(limits['host_reserve']).trim().toLowerCase();
  limits['host_reserve'] =
    given === 'auto' ? given : reserve(limits['host_reserve'], '[limits] host_reserve', problems);
  if (str(limits['total_memory']).trim().toLowerCase() !== 'auto') {
    return size(limits['total_memory'], '[limits] total_memory', problems);
  }
  const ram = ramBytes();
  let left = 0;
  try {
    left = ram - reserved(str(limits['host_reserve']), ram);
  } catch {
    left = 0;
  }
  if (left < 2 ** 30) {
    problems.push('[limits] total_memory "auto": under 1 GiB of RAM is left after host_reserve');
    return '1g';
  }
  return `${Math.floor(left / 2 ** 20)}m`;
}

// An agent's memory; "auto" lets it use all of total_memory
function memory(value: unknown, total: string, where: string, problems: string[]): string {
  return str(value).trim().toLowerCase() === 'auto' ? total : size(value, where, problems);
}

function cpus(value: unknown, where: string, problems: string[]): number {
  if (!isNumber(value) || value <= 0) {
    problems.push(`${where}: cpus must be a positive number`);
    return 1;
  }
  return value;
}

function isIp(value: string): boolean {
  if (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(value)) {
    return value.split('.').every((p) => Number(p) <= 255 && (p === '0' || !p.startsWith('0')));
  }
  return value.includes(':') && /^[0-9a-f:.]+$/i.test(value) && (value.match(/::/g) ?? []).length <= 1;
}

// A DNS name; `local` also allows a single-label name or an IP (tailscale/none setups)
function hostname(value: unknown, where: string, problems: string[], required = true, local = false): string {
  const v = str(value).toLowerCase();
  if (!v && !required) return v;
  if (DOMAIN.test(v) || (local && (LABEL.test(v) || isIp(v)))) return v;
  problems.push(`${where} ${repr(v)} is not a hostname${local ? ', a machine name or an IP address' : ''}`);
  return v;
}

function hostAgent(given: unknown, c: Table, mode: AuthMode, taken: number[], problems: string[]): HostAgentCfg {
  const s = section(given, 'host_agent', problems);
  const folder = `${str(c['data']).replace(/\/+$/, '')}/hostagent`;
  const out: HostAgentCfg = {
    enabled: s['enabled'] === true,
    port: 0,
    address: str(s['address']) || str(c['publish_address']),
    home: `${folder}/home`,
    workspace: `${folder}/workspace`,
    model: str(s['model']),
    runtime_mode: 'auto',
    thread_mode: 'local',
    projects: [],
    context: str(s['context']),
    cpu_weight: 50,
  };
  const weight = s['cpu_weight'];
  if (Number.isInteger(weight) && (weight as number) >= 1 && (weight as number) <= 10000)
    out.cpu_weight = weight as number;
  else problems.push('[host_agent] cpu_weight must be a whole number from 1 to 10000');
  if (typeof s['enabled'] !== 'boolean') problems.push('[host_agent] enabled must be true or false');
  const runtime = str(s['runtime_mode']);
  if (runtime === 'full-access') {
    problems.push('[host_agent] runtime_mode "full-access" is refused: the host agent is root, so never bypass');
  } else if ((HOST_AGENT_RUNTIME_MODES as readonly string[]).includes(runtime)) {
    out.runtime_mode = runtime as HostAgentRuntimeMode;
  } else {
    problems.push(`[host_agent] runtime_mode must be one of ${HOST_AGENT_RUNTIME_MODES.join(', ')}`);
  }
  const thread = str(s['thread_mode']);
  if (thread === 'local' || thread === 'worktree') out.thread_mode = thread;
  else problems.push('[host_agent] thread_mode must be "local" or "worktree"');
  if (typeof s['model'] !== 'string' || /\s/.test(out.model)) problems.push('[host_agent] model must be a model id');
  if (out.context && !out.context.startsWith('/')) problems.push('[host_agent] context must be an absolute path');
  out.projects = hostAgentProjects(s['projects'], problems);
  if (!out.enabled) return out;
  out.port = port(s['port'], '[host_agent] port', problems);
  if (mode !== 'tailscale' && mode !== 'none') {
    // reached on its own port: the gate and edge are not in its path
    problems.push('[host_agent] is reached on its own port, so it needs auth.mode "tailscale" or "none"');
  }
  if (taken.includes(out.port)) problems.push(`[host_agent] port ${out.port} is already a published port`);
  if (!isIp(out.address)) problems.push(`[host_agent] address ${repr(out.address)} must be an IP address`);
  return out;
}

// [[host_agent.projects]]: each a name and an absolute path, no path twice.
function hostAgentProjects(given: unknown, problems: string[]): HostAgentProject[] {
  if (!Array.isArray(given)) {
    problems.push('[host_agent] projects must be a list of {name, path}');
    return [];
  }
  const out: HostAgentProject[] = [];
  given.forEach((p: unknown, i) => {
    const where = `[host_agent] projects[${i}]`;
    if (!isTable(p)) {
      problems.push(`${where} must be a table with name and path`);
      return;
    }
    for (const k of Object.keys(p)) if (k !== 'name' && k !== 'path') problems.push(`${where} unknown key ${repr(k)}`);
    const name = str(p['name']).trim();
    const path = str(p['path']).replace(/(.)\/+$/, '$1');
    if (!name) problems.push(`${where} needs a name`);
    if (!path.startsWith('/')) problems.push(`${where} path must be an absolute path`);
    else if (out.some((x) => x.path === path)) problems.push(`${where} path ${repr(path)} is listed twice`);
    out.push({ name, path });
  });
  return out;
}

// An owner's storage name: their email as a slug (sara@example.com -> sara-example-com)
export function person(email: string): string {
  return email
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function storage(raw: Table, problems: string[]): Table {
  const s = section(raw['storage'] ?? {}, 'storage', problems);
  if (s['mode'] !== 'shared' && s['mode'] !== 'per-person') {
    problems.push('[storage] mode must be "shared" or "per-person"');
    s['mode'] = 'shared';
  }
  if (s['filesystem'] !== 'btrfs' && s['filesystem'] !== 'ext4') {
    problems.push('[storage] filesystem must be "btrfs" or "ext4"');
    s['filesystem'] = 'btrfs';
  }
  if (s['pool_size']) s['pool_size'] = size(s['pool_size'], '[storage] pool_size', problems);
  s['person_size'] =
    str(s['person_size']).toLowerCase() === 'auto' ? 'auto' : size(s['person_size'], '[storage] person_size', problems);
  s['host_reserve'] = reserve(s['host_reserve'], '[storage] host_reserve', problems);
  if (s['pool_image'] && !str(s['pool_image']).startsWith('/')) {
    problems.push('[storage] pool_image must be an absolute path');
  }
  let sizes: Table = {};
  if (isTable(s['person_sizes'])) sizes = s['person_sizes'];
  else problems.push('[storage] person_sizes must be a table of "email" = "size"');
  s['person_sizes'] = Object.fromEntries(
    Object.entries(sizes).map(([k, v]) => [k.toLowerCase(), size(v, `[storage] person_sizes ${k}`, problems)]),
  );
  return s;
}

function port(value: unknown, where: string, problems: string[]): number {
  if (!isInt(value) || value < 1 || value > 65535) {
    problems.push(`${where}: ${repr(value)} is not a port number`);
    return 0;
  }
  return value;
}

// {tool: host port} an agent's tools are also published on
function publish(value: unknown, where: string, problems: string[]): Record<string, number> {
  if (!isTable(value)) {
    problems.push(`${where} must be a table like { t3 = 7101 }`);
    return {};
  }
  const known: readonly string[] = PUBLISHABLE;
  for (const k of Object.keys(value)) {
    if (!known.includes(k)) problems.push(`${where}: unknown tool ${repr(k)} (use ${PUBLISHABLE.join(', ')})`);
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k]) => known.includes(k))
      .map(([k, v]) => [k, port(v, `${where}.${k}`, problems)]),
  );
}

// A companion's chat apps (home app first); throws unless a non-empty list of distinct known apps
export function companionApps(value: unknown): ChatApp[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`apps must be a non-empty list of ${CHAT_APPS.join(', ')}`);
  }
  const known: readonly unknown[] = CHAT_APPS;
  const bad = value.filter((a) => !known.includes(a));
  if (bad.length) throw new Error(`apps: ${bad.map(repr).join(', ')} not one of ${CHAT_APPS.join(', ')}`);
  if (new Set(value).size !== value.length) throw new Error('apps lists an app twice');
  return value as ChatApp[];
}

// The entry's apps; a state file written before apps existed has one `app` (or `kind`): read as [app]
function stateApps(e: Table): ChatApp[] | null {
  const raw = 'apps' in e ? e['apps'] : [e['app'] || e['kind'] || 'slack'];
  try {
    return companionApps(raw);
  } catch {
    return null;
  }
}

// Valid companions from the state file; broken ones are skipped with a warning, never an error
export function fromState(entries: unknown[], agentIds: string[], warn: (msg: string) => void): Companion[] {
  const out: Companion[] = [];
  const taken = new Set<string>();
  for (const e of entries) {
    const name = isTable(e) ? str(e['name']) : '';
    const apps = isTable(e) ? stateApps(e) : null;
    const ok =
      isTable(e) &&
      COMPANION_NAME.test(name) &&
      !RESERVED.has(name) &&
      !taken.has(name) &&
      agentIds.includes(str(e['agent']));
    if (!ok || !isTable(e) || !apps) {
      warn(`companion ${name || repr(e)} in the state file skipped (invalid, a duplicate, or its agent is gone)`);
      continue;
    }
    taken.add(name);
    out.push({ name, display_name: str(e['display_name'] || name).slice(0, 60), agent: str(e['agent']), apps });
  }
  return out;
}

// A stable /24 per agent: kept from the last apply, new agents take the lowest free number
function subnets(ids: string[], previous: Record<string, number>): Record<string, number> {
  const taken = new Set(ids.filter((i) => i in previous).map((i) => previous[i]));
  const out: Record<string, number> = {};
  let next = 1;
  for (const i of ids) {
    const kept = previous[i];
    if (kept !== undefined) {
      out[i] = kept;
      continue;
    }
    while (taken.has(next)) next++;
    out[i] = next++;
  }
  return out;
}

function auth(raw: Table, problems: string[]): [Table, Table, Table] {
  const a = section(raw['auth'] ?? {}, 'auth', problems);
  const cf = section(a['cloudflare'] || {}, 'auth.cloudflare', problems);
  const ta = section(a['tinyauth'] || {}, 'auth.tinyauth', problems);
  delete a['cloudflare'];
  delete a['tinyauth'];
  let mode = str(a['mode']) as AuthMode;
  if (!(mode in MODES)) {
    problems.push(`[auth] mode must be one of ${Object.keys(MODES).join(', ')}`);
    mode = 'none';
  }
  a['mode'] = mode;
  const [def, allowed] = MODES[mode];
  a['ingress'] = a['ingress'] || def;
  if (!(allowed as string[]).includes(str(a['ingress']))) {
    problems.push(
      `[auth] ingress ${repr(a['ingress'])} does not work with mode ${repr(mode)} (use [${[...allowed]
        .sort()
        .map((x) => repr(x))
        .join(', ')}])`,
    );
  }
  let admins = a['admins'];
  if (!Array.isArray(admins) || admins.length === 0 || !admins.every((x) => typeof x === 'string' && EMAIL.test(x))) {
    problems.push('[auth] admins must be a non-empty list of email addresses');
    admins = [];
  }
  a['admins'] = (admins as string[]).map((x) => x.toLowerCase());
  let domains = a['allow_domains'];
  if (!Array.isArray(domains) || !domains.every((d) => typeof d === 'string' && DOMAIN.test(d.toLowerCase()))) {
    problems.push('[auth] allow_domains must be a list of email domains, e.g. ["example.com"]');
    domains = [];
  }
  const list = domains as string[];
  if (list.length && mode !== 'cloudflare-access' && mode !== 'tinyauth') {
    problems.push('[auth] allow_domains works with cloudflare-access and tinyauth (Tailscale: use the tailnet ACL)');
  }
  a['allow_domains'] = [...new Set(list.map((d) => d.toLowerCase()))].sort();
  if (cf['network'] !== 'private' && cf['network'] !== 'public') {
    problems.push('[auth.cloudflare] network must be "private" (WARP client only) or "public" (sign-in page)');
  }
  if (typeof cf['require_warp'] !== 'boolean') problems.push('[auth.cloudflare] require_warp must be true or false');
  const session = str(cf['client_session']);
  if (!/^(\d+h)?(\d+m)?$/.test(session) || !session) {
    problems.push('[auth.cloudflare] client_session must look like 24h, 30m or 2h45m');
  }
  if (typeof cf['https'] !== 'boolean') problems.push('[auth.cloudflare] https must be true or false');
  if (mode === 'cloudflare-access' && cf['network'] === 'public' && cf['https'] === true) {
    problems.push('[auth.cloudflare] https is for network = "private"; public names are HTTPS already');
  }
  if (mode === 'cloudflare-access' && cf['network'] === 'private' && cf['require_warp'] === true) {
    problems.push('[auth.cloudflare] require_warp is for network = "public"; private is WARP-only already');
  }
  if (cf['team'] && !/^[a-z0-9][a-z0-9-]*$/.test(str(cf['team']))) {
    problems.push('[auth.cloudflare] team must be the <team> of <team>.cloudflareaccess.com');
  }
  if (mode === 'tinyauth') {
    ta['domain'] = hostname(ta['domain'], '[auth.tinyauth] domain', problems);
    for (const key of ['google_client_id_file', 'google_client_secret_file']) {
      if (ta[key] && !str(ta[key]).startsWith('/')) problems.push(`[auth.tinyauth] ${key} must be an absolute path`);
    }
  }
  const hubPort = a['hub_port'];
  if (!isInt(hubPort) || hubPort < 1 || hubPort > 65535 || hubPort === 443) {
    problems.push('[auth] hub_port must be a port number other than 443');
  }
  return [a, cf, ta];
}

export interface ResolveOptions {
  previous?: Record<string, number>; // previousSubnets of the last cluster.json
  state?: CompanionState;
  ramBytes?: () => number; // for total_memory = "auto"
  shortHost?: (domain: string) => string; // for short_host = "": the domain's short name if this machine resolves it
  warn?: (msg: string) => void;
}

// The validated, defaulted config; throws ConfigProblems listing every problem.
export function resolveCluster(raw: Table, opts: ResolveOptions = {}): ClusterConfig {
  const warn = opts.warn ?? (() => undefined);
  const problems: string[] = [];
  for (const k of Object.keys(raw).sort()) {
    if (k === 'jev') {
      problems.push('[jev] was renamed [auto_reply] (provider "native" is now "typesafe"): rename the section');
    } else if (!SECTIONS.has(k)) {
      problems.push(`unknown section [${k}]`);
    }
  }
  const c = section(raw['cluster'] ?? {}, 'cluster', problems);
  const [a, authCf, authTa] = auth(raw, problems);
  const defaults = section(raw['defaults'] ?? {}, 'defaults', problems);
  const st = storage(raw, problems);
  const hub = section(raw['hub'] ?? {}, 'hub', problems);
  const extra = hub['extra_stacks'];
  if (!Array.isArray(extra) || !extra.every((x) => typeof x === 'string' && PROJECT.test(x))) {
    problems.push('[hub] extra_stacks must be a list of Compose project names (lowercase, digits, - and _)');
    hub['extra_stacks'] = [];
  }
  for (const key of ['extra_secrets', 'extra_secrets_map']) {
    if (hub[key] && !str(hub[key]).startsWith('/')) problems.push(`[hub] ${key} must be an absolute path on this host`);
  }
  if (hub['extra_secrets_map'] && !hub['extra_secrets']) {
    problems.push('[hub] extra_secrets_map needs extra_secrets (the folder it describes)');
  }
  if (hub['bark_port']) hub['bark_port'] = port(hub['bark_port'], '[hub] bark_port', problems);
  for (const key of ['bark_url', 'bark_public']) {
    if (hub[key] && !/^https?:\/\/[^\s/]+/.test(str(hub[key]))) {
      problems.push(`[hub] ${key} must be an http(s) address, e.g. "http://host.docker.internal:7192"`);
    }
  }
  const limits = section(raw['limits'] ?? {}, 'limits', problems);
  const android = section(raw['android'] ?? {}, 'android', problems);
  const backups = section(raw['backups'] ?? {}, 'backups', problems);
  const alerts = section(raw['alerts'] ?? {}, 'alerts', problems);
  const watchdogLog = str(alerts['watchdog_log']);
  if (watchdogLog && !watchdogLog.startsWith('/')) problems.push('[alerts] watchdog_log must be an absolute path');
  const cloudflare = section(raw['cloudflare'] ?? {}, 'cloudflare', problems);
  if (!['auto', 'http2', 'quic'].includes(str(cloudflare['protocol']))) {
    problems.push('[cloudflare] protocol must be "http2", "quic" or "auto"');
  }
  const pub = section(raw['public'] ?? {}, 'public', problems);
  if (typeof pub['enabled'] !== 'boolean') problems.push('[public] enabled must be true or false');
  const pubPattern = str(pub['hostname']).trim();
  const pubZone = str(pub['zone']).trim() || (pubPattern ? zoneFor(pubPattern, str(cloudflare['zone'])) : '');
  if (pubZone && !DOMAIN.test(pubZone)) problems.push('[public] zone must be a domain, e.g. "example.com"');
  if (pub['enabled'] === true || pubPattern) problems.push(...patternProblems(pubPattern, pubZone));
  const coolify = section(raw['coolify'] ?? {}, 'coolify', problems);
  const images = section(raw['images'] ?? {}, 'images', problems);
  const updates = section(raw['updates'] ?? {}, 'updates', problems);
  if (updates['agentlab'] !== 'off' && updates['agentlab'] !== 'daily') {
    problems.push('[updates] agentlab must be "off" or "daily"');
  }
  if (!TIME.test(str(updates['time']))) problems.push('[updates] time must be HH:MM');
  if (updates['on_busy'] !== 'defer' && updates['on_busy'] !== 'resume') {
    problems.push('[updates] on_busy must be "defer" or "resume"');
  }
  for (const key of ['agent_tools_hours', 'wait_hours']) {
    const v = updates[key];
    if (!isNumber(v) || v < 0) problems.push(`[updates] ${key} must be a number of hours (0 or more)`);
  }
  if (!str(updates['branch']).trim()) problems.push('[updates] branch must name a branch');
  if (str(updates['deps_git_home']) && !str(updates['deps_git_home']).startsWith('/')) {
    problems.push('[updates] deps_git_home must be an absolute path');
  }
  const policy = section(raw['companion_policy'] ?? {}, 'companion_policy', problems);
  if (typeof policy['self_service'] !== 'boolean') {
    problems.push('[companion_policy] self_service must be true or false');
  }
  const cap = policy['max_per_agent'];
  if (!isInt(cap) || cap < 0) problems.push('[companion_policy] max_per_agent must be a whole number');
  const jev = section(raw['auto_reply'] ?? {}, 'auto_reply', problems);
  const jevApps = jev['apps'];
  if (!Array.isArray(jevApps)) {
    problems.push('[auto_reply] apps must be a list of chat apps');
  } else {
    for (const a of jevApps) {
      if (a === 'whatsapp') {
        problems.push('[auto_reply] apps: "whatsapp" has no auto-reply (its trigger word calls it)');
      } else if (typeof a !== 'string' || !isChatApp(a)) {
        problems.push(
          `[auto_reply] apps: ${repr(a)} is not one of ${CHAT_APPS.filter((x) => x !== 'whatsapp').join(', ')}`,
        );
      }
    }
    if (new Set(jevApps).size !== jevApps.length) problems.push('[auto_reply] apps lists an app twice');
  }
  const jevProvider = AUTO_REPLY_PROVIDERS.find((p) => p === jev['provider']);
  if (!jevProvider) {
    problems.push(`[auto_reply] provider must be one of ${AUTO_REPLY_PROVIDERS.map((p) => `"${p}"`).join(', ')}`);
  }
  if (typeof jev['model'] !== 'string') problems.push('[auto_reply] model must be a string');
  if (typeof jev['base_url'] !== 'string') problems.push('[auto_reply] base_url must be a string');
  const jevThreshold = jev['threshold'];
  if (typeof jevThreshold !== 'number' || !(jevThreshold >= 0 && jevThreshold <= 1)) {
    problems.push('[auto_reply] threshold must be a number from 0 to 1');
  }
  images['registry'] = str(images['registry']).replace(/\/+$/, '');
  const mode = a['mode'] as AuthMode;

  const local = mode === 'tailscale' || mode === 'none';
  c['domain'] = hostname(c['domain'], '[cluster] domain', problems, true, local);
  c['hub_domain'] =
    mode === 'tailscale'
      ? hostname(c['hub_domain'] || c['domain'], '[cluster] hub_domain', problems, true, true)
      : hostname(c['hub_domain'], '[cluster] hub_domain', problems, true, local);
  c['coolify_domain'] = hostname(c['coolify_domain'], '[cluster] coolify_domain', problems, false);
  const shortGiven = str(c['short_host']).trim().toLowerCase();
  if (shortGiven && !LABEL.test(shortGiven)) {
    problems.push(
      `[cluster] short_host ${repr(c['short_host'])} must be one name with no dots, e.g. "box" ("" finds it)`,
    );
  }
  let hosts = [str(c['domain']), str(c['coolify_domain']), mode === 'tinyauth' ? str(authTa['domain']) : ''];
  if (mode !== 'tailscale') hosts.push(str(c['hub_domain']));
  hosts = hosts.filter(Boolean);
  if (new Set(hosts).size !== hosts.length) {
    problems.push('domain, hub_domain, coolify_domain and the tinyauth domain must all differ');
  }
  const pair = str(c['pair_domain']).toLowerCase();
  if (pair && (!pair.includes('{id}') || !DOMAIN.test(pair.replace('{id}', 'x')))) {
    problems.push('[cluster] pair_domain must be a hostname pattern with {id}, e.g. "{id}-t3.example.com"');
  }
  c['pair_domain'] = mode === 'cloudflare-access' || mode === 'tinyauth' ? pair : '';
  if (pair && mode === 'cloudflare-access' && authCf['network'] === 'private' && authCf['https'] !== true) {
    problems.push(
      '[cluster] pair_domain with network = "private" needs [auth.cloudflare] https = true (the T3 apps only ' +
        'connect over HTTPS): turn it on, or remove pair_domain',
    );
  }
  if (mode === 'cloudflare-access' && authCf['require_warp'] === true && pair) {
    problems.push('[cluster] pair_domain would bypass require_warp: remove it');
  }
  if (c['deploy'] !== 'coolify' && c['deploy'] !== 'compose')
    problems.push('[cluster] deploy must be "coolify" or "compose"');
  if (c['isolation'] !== 'sysbox' && c['isolation'] !== 'unconfined') {
    problems.push('[cluster] isolation must be "sysbox" or "unconfined"');
  }
  if (typeof c['wsl_autostart'] !== 'boolean') problems.push('[cluster] wsl_autostart must be true or false');
  if (!str(c['data']).startsWith('/')) problems.push('[cluster] data must be an absolute path');
  const data = str(c['data']).replace(/\/+$/, '') || '/';

  const total = totalMemory(limits, problems, opts.ramBytes ?? (() => 0));
  const defaultMemory = memory(defaults['memory'], total, '[defaults] memory', problems);
  const defaultCpus = cpus(defaults['cpus'], '[defaults] cpus', problems);

  const agents: Agent[] = [];
  const seen: string[] = [];
  let rawAgents = raw['agents'] ?? [];
  if (!Array.isArray(rawAgents) || rawAgents.length === 0) {
    problems.push('at least one [[agents]] entry is required');
    rawAgents = [];
  }
  (rawAgents as unknown[]).forEach((entry, i) => {
    const where = `[[agents]] #${i + 1}`;
    if (!isTable(entry)) {
      problems.push(`${where} must be a table`);
      return;
    }
    for (const k of Object.keys(entry)) if (!AGENT_KEYS.has(k)) problems.push(`${where}: unknown key ${repr(k)}`);
    const aid = str(entry['id']);
    const owner = str(entry['owner']).toLowerCase();
    if (!ID.test(aid) || RESERVED.has(aid)) {
      problems.push(
        `${where}: id ${repr(aid)} must be lowercase letters, digits and dashes (not [${[...RESERVED]
          .sort()
          .map((x) => repr(x))
          .join(', ')}])`,
      );
    }
    if (seen.includes(aid)) problems.push(`${where}: id ${repr(aid)} is used twice`);
    seen.push(aid);
    if (!EMAIL.test(owner)) problems.push(`${where} (${aid}): owner must be an email address`);
    const pairDomain = str(c['pair_domain']);
    const pairHost = pairDomain ? pairDomain.replace('{id}', aid) : '';
    const color = str(entry['color']);
    if (color && !(COLORS as readonly string[]).includes(color)) {
      problems.push(`${where} (${aid}): color ${repr(color)} must be one of ${COLORS.join(', ')}`);
    }
    let unit: string;
    let path: string;
    if (st['mode'] === 'per-person') {
      unit = `${data}/people/${person(owner)}`;
      path = `${unit}/${aid}`;
    } else {
      unit = st['pool_size'] ? `${data}/agents` : '';
      path = `${data}/agents/${aid}`;
    }
    agents.push({
      id: aid,
      owner,
      memory: memory(entry['memory'] ?? defaultMemory, total, `${where} memory`, problems),
      cpus: cpus(entry['cpus'] ?? defaultCpus, `${where} cpus`, problems),
      upstream: `http://agent-${aid}`,
      hostname: str(entry['hostname']) || `agent-${aid}`,
      image: str(entry['image']),
      publish: publish(entry['publish'] ?? {}, `${where} publish`, problems),
      path,
      storage_unit: unit, // '' = the host's filesystem
      subnet: '',
      pair_host: pairHost,
      color,
    });
  });
  const hubPublish = isInt(hub['publish']) ? hub['publish'] : 0;
  const published = agents.flatMap((x) => Object.values(x.publish)).concat(hubPublish ? [hubPublish] : []);
  if (published.length) {
    port(hubPublish || 1, '[hub] publish', problems);
    const owners = new Set(agents.map((x) => x.owner));
    if ((mode !== 'tailscale' && mode !== 'none') || owners.size > 1) {
      problems.push(
        'published ports (agents.publish, hub.publish) bypass the gate: they are allowed only ' +
          'with auth.mode "tailscale" or "none" and a single owner',
      );
    }
    if (published.length !== new Set(published).size) problems.push('a published port is used twice');
  }
  const slugs = new Map<string, string[]>();
  for (const o of new Set(agents.map((x) => x.owner).filter((o) => EMAIL.test(o)))) {
    slugs.set(person(o), [...(slugs.get(person(o)) ?? []), o]);
  }
  const taken = published.concat(isInt(hub['bark_port']) && hub['bark_port'] ? [hub['bark_port']] : []);
  const hostAgentCfg = hostAgent(raw['host_agent'] ?? {}, c, mode, taken, problems);
  if (hostAgentCfg.enabled && seen.includes(HOST_AGENT_ID)) {
    problems.push(`an agent is named ${repr(HOST_AGENT_ID)}, which the hub uses for the host agent: rename it`);
  }
  for (const v of slugs.values()) {
    if (v.length > 1) problems.push(`owners ${[...v].sort().join(' and ')} map to the same storage name; rename one`);
  }
  const personSizes = st['person_sizes'] as Record<string, string>;
  const owners = new Set(agents.map((x) => x.owner));
  for (const email of Object.keys(personSizes)) {
    if (!owners.has(email)) problems.push(`[storage] person_sizes: ${email} owns no agent`);
  }
  if (agents.length > 254) {
    problems.push('at most 254 agents (one /24 each in 10.207.0.0/16)');
  } else {
    const nets = subnets(
      agents.map((x) => x.id),
      opts.previous ?? {},
    );
    for (const x of agents) x.subnet = SUBNET(nets[x.id] ?? 0);
  }
  const pairHosts = agents.map((x) => x.pair_host).filter(Boolean);
  if (pairHosts.some((h) => hosts.includes(h))) {
    problems.push('a pair host collides with domain, hub_domain or coolify_domain');
  }
  let barkHost = '';
  const barkPort = isInt(hub['bark_port']) ? hub['bark_port'] : 0;
  if (barkPort && mode === 'cloudflare-access' && authCf['network'] === 'private') {
    const zone = str(cloudflare['zone']) || str(c['domain']).split('.').slice(1).join('.');
    barkHost = hostname(hub['bark_hostname'] || `bark.${zone}`, '[hub] bark_hostname', problems);
    if (hosts.includes(barkHost) || pairHosts.includes(barkHost)) {
      problems.push('[hub] bark_hostname collides with domain, hub_domain, coolify_domain or a pair host');
    }
  } else if (hub['bark_hostname']) {
    problems.push('[hub] bark_hostname is a private name: it needs bark_port and network = "private"');
  }

  let companions: Companion[] = [];
  const rawCompanions = raw['companions'];
  (Array.isArray(rawCompanions) ? rawCompanions : []).forEach((comp: unknown, i) => {
    const where = `[[companions]] #${i + 1}`;
    if (!isTable(comp)) {
      problems.push(`${where} must be a table`);
      return;
    }
    for (const k of Object.keys(comp)) if (!COMPANION_KEYS.has(k)) problems.push(`${where}: unknown key ${repr(k)}`);
    const name = str(comp['name']);
    if (!COMPANION_NAME.test(name) || RESERVED.has(name)) {
      problems.push(`${where}: name ${repr(name)} must be 2-30 lowercase letters, digits and dashes`);
    }
    if (!seen.includes(str(comp['agent']))) {
      problems.push(`${where} (${name}): agent ${repr(comp['agent'])} is not an agent id`);
    }
    let apps: ChatApp[] = ['slack']; // a wrong one is a problem, so never used
    try {
      apps = companionApps(comp['apps'] ?? ['slack']);
    } catch (error) {
      problems.push(`${where} (${name}): ${(error as Error).message}`);
    }
    companions.push({ name, display_name: str(comp['display_name']) || name, agent: str(comp['agent']), apps });
  });
  const names = companions.map((x) => x.name);
  for (const x of [...new Set(names.filter((n) => names.indexOf(n) !== names.lastIndexOf(n)))].sort()) {
    problems.push(`companion ${repr(x)} is defined twice`);
  }
  const state = opts.state ?? { companions: [], seeded: [] };
  const live = fromState(state.companions, seen, warn);
  const have = new Set(live.map((x) => x.name));
  const seeded = new Set(state.seeded);
  const seeds = companions.filter((x) => !seeded.has(x.name) && !have.has(x.name));
  companions = [...live, ...seeds];

  if (typeof backups['enabled'] !== 'boolean') problems.push('[backups] enabled must be true or false');
  if (!TIME.test(str(backups['time']))) problems.push('[backups] time must be HH:MM');
  if (!isInt(backups['keep_days']) || backups['keep_days'] < 1) {
    problems.push('[backups] keep_days must be a whole number of days, at least 1');
  }
  const wsl = wslSection(raw['wsl'] ?? {}, problems);
  const psi = limits['throttle_io_psi_max'];
  if (!isNumber(psi) || psi <= 0 || psi > 100) problems.push('[limits] throttle_io_psi_max must be a percentage');
  const secrets = `${data}/secrets`;
  const apiToken = str(cloudflare['api_token_file']) || `${secrets}/cloudflare-api.token`;
  const acmeToken = str(cloudflare['acme_token_file']) || apiToken;
  const coolifyToken = str(coolify['token_file']) || `${secrets}/coolify.token`;
  const googleId = str(authTa['google_client_id_file']) || `${secrets}/tinyauth-google-id`;
  const googleSecret = str(authTa['google_client_secret_file']) || `${secrets}/tinyauth-google-secret`;
  if (problems.length) throw new ConfigProblems(`cluster.toml has problems:\n  ${problems.join('\n  ')}`);

  // with a private name the Bark server is on the edge network only, so the hub reaches it there
  const barkUrl = barkHost ? 'http://bark:8080' : barkPort ? `http://host.docker.internal:${barkPort}` : '';
  const scheme = authCf['https'] === true ? 'https' : 'http';
  const network = authCf['network'] as 'private' | 'public';
  return {
    name: str(c['name']),
    domain: str(c['domain']),
    timezone: str(c['timezone']),
    data,
    deploy: c['deploy'] as ClusterJson['deploy'],
    isolation: c['isolation'] as ClusterJson['isolation'],
    wsl_autostart: c['wsl_autostart'] as boolean,
    auth: {
      mode,
      ingress: a['ingress'] as Ingress,
      admins: a['admins'] as string[],
      allow_domains: a['allow_domains'] as string[],
      cloudflare: {
        team: str(authCf['team']),
        audience: str(authCf['audience']),
        network: mode === 'cloudflare-access' ? network : '',
        require_warp: authCf['require_warp'] === true && mode === 'cloudflare-access',
        https: authCf['https'] === true && mode === 'cloudflare-access' && network === 'private',
      },
      tinyauth: { domain: mode === 'tinyauth' ? str(authTa['domain']) : '' },
      hub_port: a['hub_port'] as number,
    },
    hub_domain: str(c['hub_domain']),
    publish_address: str(c['publish_address']),
    hub: {
      publish: hubPublish,
      extra_stacks: hub['extra_stacks'] as string[],
      extra_secrets: {
        folder: str(hub['extra_secrets']).replace(/\/+$/, ''),
        map: str(hub['extra_secrets_map']),
        label: str(hub['extra_secrets_label']) || 'Other secrets',
      },
    },
    bark: {
      url: (str(hub['bark_url']) || barkUrl).replace(/\/+$/, ''),
      public: (str(hub['bark_public']) || (barkHost ? `${scheme}://${barkHost}` : '')).replace(/\/+$/, ''),
      port: barkPort,
      hostname: barkHost,
    },
    coolify_domain: str(c['coolify_domain']),
    pair_domain: str(c['pair_domain']),
    short_host: shortGiven || (opts.shortHost?.(str(c['domain'])) ?? ''),
    short_host_set: Boolean(shortGiven),
    agents,
    defaults: { memory: defaultMemory, cpus: defaultCpus },
    storage: {
      mode: st['mode'] as ClusterJson['storage']['mode'],
      pool_size: str(st['pool_size']),
      pool_image: str(st['pool_image']) || `${data}/disks/pool.img`,
      person_size: str(st['person_size']),
      host_reserve: str(st['host_reserve']),
      filesystem: st['filesystem'] as Filesystem,
    },
    limits: {
      total_memory: total,
      host_reserve: str(limits['host_reserve']),
      throttle: { agent_gb: gb(defaultMemory), pool_gb: gb(total), io_psi_max: psi as number },
    },
    android: { enabled: Boolean(android['enabled']), system_image: str(android['system_image']) },
    backups: {
      enabled: backups['enabled'] as boolean,
      keep_days: backups['keep_days'] as number,
      time: str(backups['time']),
    },
    // unset on WSL: the events agentlab's own Windows watchdog writes (agentctl's wslhost.WATCHDOG_EVENTS)
    alerts: {
      watchdog_log:
        watchdogLog || (c['wsl_autostart'] && wsl.watchdog ? '/mnt/c/ProgramData/agentlab/watchdog.jsonl' : ''),
    },
    companions,
    seed: seeds.map((x) => x.name),
    companion_policy: { self_service: policy['self_service'] as boolean, max_per_agent: cap as number },
    updates: {
      agentlab: updates['agentlab'] as 'off' | 'daily',
      time: str(updates['time']),
      branch: str(updates['branch']),
      agent_tools_hours: updates['agent_tools_hours'] as number,
      wait_hours: updates['wait_hours'] as number,
      on_busy: updates['on_busy'] as 'defer' | 'resume',
      // unset: the host agent's home, whose git signs and whose gh is signed in
      deps_git_home: str(updates['deps_git_home']) || (hostAgentCfg.enabled ? hostAgentCfg.home : ''),
    },
    public: { enabled: pub['enabled'] === true, zone: pubZone, hostname: pubPattern },
    // Below: agentctl-only keys (file paths, never secrets), left out of cluster.json.
    cloudflare: {
      account_id: str(cloudflare['account_id']),
      zone: str(cloudflare['zone']),
      api_token_file: apiToken,
      acme_token_file: acmeToken,
      login_method: str(authCf['login_method']),
      client_session: str(authCf['client_session']),
      protocol: cloudflare['protocol'] as TunnelProtocol,
    },
    coolify: { url: str(coolify['url']), token_file: coolifyToken, project: str(coolify['project']) },
    auto_reply: {
      apps: (Array.isArray(jevApps) ? jevApps : []) as ChatApp[],
      provider: jevProvider ?? 'typesafe',
      model: str(jev['model']).trim() || AUTO_REPLY_MODELS[jevProvider ?? 'typesafe'],
      threshold: typeof jevThreshold === 'number' ? jevThreshold : 0.6,
      key_file: str(jev['key_file']) || `${secrets}/auto-reply.key`,
      base_url: str(jev['base_url']).trim(),
    },
    images: { registry: str(images['registry']), tag: str(images['tag']) },
    tinyauth: {
      domain: str(authTa['domain']),
      google_client_id_file: googleId,
      google_client_secret_file: googleSecret,
      image: str(authTa['image']),
    },
    person_sizes: personSizes,
    host_agent: hostAgentCfg,
    wsl,
  };
}

const WINDOWS_PATH = /^[A-Za-z]:\\[^'"`\n\r]+$/;
const LINUX_MOUNT = /^\/[\w./-]*$/;
const WINDOWS_TASK = /^\\([^'"`\n\r\\]+\\)*[^'"`\n\r\\]+$/;

// [wsl]: every value lands in a PowerShell script, so each is checked against what it may hold
function wslSection(given: unknown, problems: string[]): WslCfg {
  const w = section(given, 'wsl', problems);
  if (typeof w['watchdog'] !== 'boolean') problems.push('[wsl] watchdog must be true or false');
  const list = (key: string, shape: RegExp, example: string): string[] => {
    const v = w[key];
    if (Array.isArray(v) && v.every((x) => typeof x === 'string' && shape.test(x))) return v as string[];
    problems.push(`[wsl] ${key} must be a list like [${example}]`);
    return [];
  };
  return {
    watchdog: w['watchdog'] === true,
    vhds: list('vhds', WINDOWS_PATH, "'E:\\WSL\\media.vhd'"),
    mounts: list('mounts', LINUX_MOUNT, '"/srv/media"'),
    retire_tasks: list('retire_tasks', WINDOWS_TASK, "'\\Homelab\\Homelab Boot'"),
    retire_files: list('retire_files', WINDOWS_PATH, "'D:\\homelab\\scripts\\boot-check.sh'"),
  };
}

// cluster.json: the resolved config minus agentctl's own settings, read by the gate, hub, edge, host and Docket
export function publicCluster(cfg: ClusterConfig): ClusterJson & { host_agent?: HostAgentJson } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg)) if (!(PRIVATE as readonly string[]).includes(k)) out[k] = v;
  const ha = cfg.host_agent;
  if (ha.enabled) {
    const listed: HostAgentJson = {
      id: HOST_AGENT_ID,
      owner: cfg.auth.admins[0] ?? '',
      upstream: `http://${HOST_AGENT_ADDRESS}`,
      publish: { t3: ha.port },
      host: true,
    };
    out['host_agent'] = listed;
  }
  return out as unknown as ClusterJson & { host_agent?: HostAgentJson };
}
