// cluster.toml -> the resolved cluster (cluster.json plus agentctl's own keys); validation is strict and names the
// exact key. agentctl owns this file: it is the only writer of cluster.json.
import { dirname } from 'node:path';
import { isRecord } from '@agentlab/core/json';
import { LABEL } from '@agentlab/core/name-rules';
import { CLOUDFLARE_TEAM, COMPANION_NAME, EMAIL, ID, RESERVED } from '@agentlab/core/names';
import { person } from '@agentlab/core/person-rules';
import { sizeOf } from '@agentlab/core/size-rules';
import { ClusterChannel, DEFAULT_IOS_RUNTIME, type Agent, type ClusterJson, type Companion } from './schema.ts';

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
export interface ClusterConfig extends Omit<ClusterJson, 'host_agent'> {
  bark: Bark;
  seed: string[];
  cloudflare: {
    account_id: string;
    zone: string;
    api_token_file: string;
    acme_token_file: string;
    login_method: string;
    client_session: string;
    tunnel_idp: boolean; // the login provider's host joins Include-mode split tunnels too
    protocol: TunnelProtocol;
  };
  coolify: { url: string; token_file: string; project: string };
  images: { registry: string; tag: string };
  tinyauth: { domain: string; google_client_id_file: string; google_client_secret_file: string; image: string };
  person_sizes: Record<string, string>; // owner email -> size
  host_agent: HostAgentCfg;
  wsl: WslCfg;
  volumes: VolumeCfg[];
}

// [volumes.<name>]: a host folder mounted into some agents, like a Docker volume shared by containers.
export interface VolumeCfg {
  name: string; // its table name in cluster.toml
  source: string; // the host folder
  target: string; // where agents see it, ~ expanded to the agent's home
  read_only: boolean;
  agents: string[]; // the agents that mount it (from owners and agents; every agent when neither is set)
  default_source: boolean; // source is agentlab's own <data>/volumes/<name>, so apply may create it
}

// On WSL: what agentlab's Windows boot task and freeze watchdog do (agentctl's wslhost.ts).
export interface WslCfg {
  watchdog: boolean; // the freeze watchdog, installed with [cluster] wsl_autostart
  vhds: string[]; // Windows paths of disks attached (--bare) before the distro starts
  mounts: string[]; // Linux mount points the boot task mounts and checks once the distro is up
  retire_tasks: string[]; // hand-made Windows tasks agentlab's replace ('\Folder\Name'), removed once agentlab's run
  retire_files: string[]; // hand-made scripts kept as <name>.retired (a retired task's -File script goes too)
  compact_time: string; // HH:MM: when the boot task may compact that disk (weekly, or once agentctl asks)
  disk_headroom: string; // the distro's disk is capped at [storage] budget plus this (the OS, the host's own Docker)
  disk_type: WslDiskType; // 'fixed': the distro's disk is a fixed-size VHDX at that cap, never resized or compacted
}

export const WSL_DISK_TYPES = ['dynamic', 'fixed'] as const;
export type WslDiskType = (typeof WSL_DISK_TYPES)[number];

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
  user: string; // the Linux user it runs as, owning its folder ('' for root)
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
  folder: string; // its folder on the host (HOME's parent), whose bytes count toward the storage budget
  host: true;
}

// <data>/state/companions.json: entries are companions plus created_at, unchecked until fromState
export interface CompanionState {
  companions: Table[];
  seeded: string[];
}

// <data>/state/channels.json: the people's channels (unchecked until channelsFromState)
export interface ChannelsState {
  channels: Table[];
}

// Valid channels from the state file, attachments only to companions that exist; broken entries are skipped with a
// warning, never an error.
export function channelsFromState(
  state: ChannelsState,
  companions: readonly Companion[],
  warn: (msg: string) => void,
): ClusterChannel[] {
  const names = new Set(companions.map((c) => c.name));
  const channels: ClusterChannel[] = [];
  for (const entry of state.channels) {
    const parsed = ClusterChannel.safeParse(entry);
    if (!parsed.success || channels.some((c) => c.id === parsed.data.id)) {
      const why = parsed.success ? '' : `: ${parsed.error.issues.map((i) => i.message).join('; ')}`;
      warn(`state/channels.json: skipped a broken or repeated channel ${JSON.stringify(entry['id'] ?? '')}${why}`);
      continue;
    }
    channels.push({ ...parsed.data, attach: parsed.data.attach.filter((a) => names.has(a.companion)) });
  }
  return channels;
}

export class ConfigProblems extends Error {}

export const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
export const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
export const AGE_RECIPIENT = /^age1[02-9ac-hj-np-z]{58}$/; // an age public key: bech32, 62 characters
export const TINYAUTH_IMAGE = 'ghcr.io/tinyauthapp/tinyauth:v5.1.3'; // the oldest safe: CVE-2026-77560, GHSA-r27r-rr9v-vv37
export const COLORS = ['green', 'pink', 'violet', 'amber', 'sky', 'red', 'teal', 'indigo'] as const; // apps/web hues.ts
export const PUBLISHABLE = ['t3', 'accounts', 'browser', 'terminal', 'files'] as const;
export const PRIVATE = [
  'cloudflare',
  'coolify',
  'images',
  'tinyauth',
  'person_sizes',
  'seed',
  'bark',
  'host_agent',
  'wsl',
  'volumes',
] as const;
export const HOST_AGENT_ID = 'host'; // how the hub knows the host agent
export const HOST_AGENT_ADDRESS = '10.207.0.1'; // the host on agentlab-edge: its Accounts app listens there
const SUBNET = (n: number): string => `10.207.${n}.0/24`; // agent n's network; 10.207.0.0/24 is the edge's
const AGENTS_MAX = 252; // 10.207.253-255.0/24 are the hub over WARP, the published port and Docket
const PROJECT = /^[a-z0-9][a-z0-9_-]*$/; // what Docker Compose accepts as a project name
const AGENT_KEYS = new Set(['id', 'owner', 'memory', 'cpus', 'publish', 'hostname', 'image', 'color', 'gpu']);
const COMPANION_KEYS = new Set(['name', 'agent', 'display_name']);

const T3_FRONTEND_HTTPS_PORT = 8444; // Tailscale ingress: beside the hub's 8443

const MODES: Record<AuthMode, [Ingress, Ingress[]]> = {
  'cloudflare-access': ['cloudflared', ['cloudflared']],
  tailscale: ['tailscale', ['tailscale']],
  netbird: ['netbird', ['netbird']],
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
    hooks_domain: '',
    publish_via_gate: false,
    access_log: false,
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
    t3_frontend_port: 7193,
    t3_frontend_https_port: 0,
    t3_frontend_warp: undefined, // unset: on for a Cloudflare private network that set t3_frontend_https_port (the old way)
    t3_frontend_version: '',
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
    admin_open_agents: false,
    allow_domains: [],
    hub_port: 8443,
    cloudflare: {},
    tinyauth: {},
    netbird: {},
  },
  'auth.cloudflare': {
    team: '',
    audience: '',
    login_method: '',
    network: 'private',
    require_warp: false,
    client_session: '24h',
    tunnel_idp: false,
    https: false,
  },
  'auth.netbird': {
    management_url: 'https://api.netbird.io',
    address: '', // this machine's NetBird address: the edge's ports bind to it, so only the tunnel reaches them
    port: 80, // the edge's port for `domain`; the hub is on hub_port, plain http over the tunnel
    interface: 'wt0', // the NetBird interface: the firewall lets the edge's ports take traffic from it alone; '' none (WSL)
    users_group: '', // peers in this NetBird group may sign in without an agent; '' lets only the people listed
    admins_group: '', // peers in this NetBird group are admins, beside [auth] admins
    users: {}, // person's email = NetBird user id: the id is who they are, the email may change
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
    budget: 'auto',
    pool_size: '',
    pool_image: '',
    person_size: '80G',
    person_sizes: {},
    host_reserve: '15%',
    filesystem: 'btrfs',
  },
  limits: {
    total_memory: '96g',
    host_reserve: 'auto',
    service_memory: '2g',
    agent_pids: 16384,
    throttle_io_psi_max: 25,
  },
  android: { enabled: false, system_image: 'system-images;android-35;google_apis;x86_64' },
  ios: { enabled: false, runtime: DEFAULT_IOS_RUNTIME },
  gpu: { enabled: false }, // true lets agents' Chrome draw on the PC's graphics card (WSL only)
  t3: { connect: false }, // true lets agents use T3 Connect (T3's cloud relay), which skips every agentlab sign-in rule
  backups: { enabled: true, keep_days: 14, time: '03:30', recipient: '' }, // recipient '': sets are not encrypted
  alerts: { watchdog_log: '' }, // '' : no out-of-band watchdog log to report firings from
  cloudflare: { account_id: '', zone: '', api_token_file: '', acme_token_file: '', protocol: 'http2' },
  coolify: { url: 'http://127.0.0.1:8000', token_file: '', project: 'agentlab' },
  images: { registry: '', tag: 'latest' },
  updates: {
    agentlab: 'off',
    time: '04:30',
    branch: 'main',
    agent_tools_hours: 6,
    wait_hours: 4,
    on_busy: 'defer',
    git_auth: 'none',
    deps: 'daily',
    signers_file: '', // '' : no signature check on the commit an update takes
    deps_git_home: '', // no longer read (the dependency job tests on the machine): accepted so older files still load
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
    user: '',
  },
  wsl: {
    watchdog: true,
    vhds: [],
    mounts: [],
    retire_tasks: [],
    retire_files: [],
    compact_time: 'auto', // an hour before the earlier of [backups] time and [updates] time
    disk_headroom: '20G',
    disk_type: 'dynamic',
  },
};
const SECTIONS = new Set([
  'cluster',
  'hub',
  'auth',
  'defaults',
  'storage',
  'limits',
  'android',
  'ios',
  'gpu',
  't3',
  'backups',
  'alerts',
  'cloudflare',
  'coolify',
  'images',
  'updates',
  'companion_policy',
  'host_agent',
  'wsl',
  'agents',
  'companions',
  'volumes',
]);

// '12g', '60G', '512m' -> bytes; throws on anything else
export function sizeBytes(text: unknown): number {
  const bytes = sizeOf(text);
  if (bytes === undefined) throw new Error(`not a size: ${repr(text)} (use e.g. 12g or 60G)`);
  return bytes;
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
  return isRecord(v);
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
  let left: number;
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

const USER_NAME = /^[a-z_][a-z0-9_-]*$/;

function hostAgent(
  given: unknown,
  c: Table,
  mode: AuthMode,
  taken: number[],
  problems: string[],
  defaultUser: (folder: string) => string,
): HostAgentCfg {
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
    user: str(s['user']) === 'root' ? '' : str(s['user']), // rootless unless set to root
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
  if (typeof s['user'] !== 'string' || (out.user && !USER_NAME.test(out.user)))
    problems.push('[host_agent] user must be a Linux user name ("" or "root" for root)');
  if (!s['user']) {
    const fallback = defaultUser(folder);
    if (USER_NAME.test(fallback)) out.user = fallback; // else root
  }
  out.projects = hostAgentProjects(s['projects'], problems);
  if (!out.enabled) return out;
  out.port = port(s['port'], '[host_agent] port', problems);
  if (mode !== 'tailscale' && mode !== 'netbird' && mode !== 'none') {
    // reached on its own port: the gate and edge are not in its path
    problems.push('[host_agent] is reached on its own port, so it needs auth.mode "tailscale", "netbird" or "none"');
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

export { person };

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
  // the one disk budget: the agents' pool is its size, and every part in it has a share of it (@agentlab/core/storage)
  const budget = str(s['budget']).toLowerCase();
  // unset or "auto": the pool's own size when it has one, so an existing pool is never judged (or sized) smaller
  s['budget'] =
    budget === 'auto' || !budget ? str(s['pool_size']) || '100g' : size(s['budget'], '[storage] budget', problems);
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

// Valid companions from the state file; broken ones are skipped with a warning, never an error
export function fromState(entries: unknown[], agentIds: string[], warn: (msg: string) => void): Companion[] {
  const out: Companion[] = [];
  const taken = new Set<string>();
  for (const e of entries) {
    const name = isTable(e) ? str(e['name']) : '';
    const ok =
      isTable(e) &&
      COMPANION_NAME.test(name) &&
      !RESERVED.has(name) &&
      !taken.has(name) &&
      agentIds.includes(str(e['agent']));
    if (!ok || !isTable(e)) {
      warn(`companion ${name || repr(e)} in the state file skipped (invalid, a duplicate, or its agent is gone)`);
      continue;
    }
    taken.add(name);
    out.push({ name, display_name: str(e['display_name'] || name).slice(0, 60), agent: str(e['agent']) });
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

const NETBIRD_INTERFACE = /^[A-Za-z0-9_.-]{1,15}$/; // what Linux accepts as an interface name
const NETBIRD_GROUP = /^[^\p{Cc}]{1,128}$/u;

// The management API's base, as the readers use it (they add `/api/peers`): NetBird's docs name a self-hosted API as
// `https://<domain>/api`, so a trailing `/api` is accepted and dropped here, once, for every reader.
const netbirdBase = (url: string): string =>
  url
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/api$/i, '')
    .replace(/\/+$/, '');

// [auth.netbird]: the management API's address, the group names, the pinned users; every value checked once here.
function netbird(nb: Table, problems: string[]): void {
  const url = netbirdBase(str(nb['management_url']));
  if (!/^https?:\/\/[^\s/@?#]+(\/[^\s?#]*)?$/.test(url)) {
    problems.push(
      '[auth.netbird] management_url must be an http(s) address with no login, e.g. "https://api.netbird.io"',
    );
  }
  nb['management_url'] = url;
  const address = str(nb['address']).trim();
  if (address && !isIp(address)) problems.push(`[auth.netbird] address ${repr(address)} must be an IP address`);
  nb['address'] = address;
  nb['port'] = port(nb['port'], '[auth.netbird] port', problems);
  const device = str(nb['interface']).trim();
  if (device && !NETBIRD_INTERFACE.test(device)) {
    problems.push('[auth.netbird] interface must be a network interface name, e.g. "wt0" ("" for none)');
  }
  nb['interface'] = device;
  for (const key of ['users_group', 'admins_group']) {
    const group = str(nb[key]).trim();
    if (group && !NETBIRD_GROUP.test(group)) problems.push(`[auth.netbird] ${key} must be a NetBird group name`);
    nb[key] = group;
  }
  const given = nb['users'];
  if (!isTable(given)) {
    problems.push('[auth.netbird] users must be a table of "email" = "NetBird user id"');
    nb['users'] = {};
    return;
  }
  const users: Record<string, string> = {};
  for (const [email, value] of Object.entries(given)) {
    const who = email.trim().toLowerCase();
    const id = typeof value === 'string' ? value.trim() : '';
    if (!EMAIL.test(who)) problems.push(`[auth.netbird] users: ${repr(email)} must be an email address`);
    else if (!id || /[\s\p{Cc}]/u.test(id)) {
      problems.push(`[auth.netbird] users ${who}: the NetBird user id must be a string with no spaces`);
    } else users[who] = id;
  }
  if (new Set(Object.values(users)).size !== Object.keys(users).length) {
    problems.push('[auth.netbird] users: a NetBird user id is pinned to two people');
  }
  nb['users'] = users;
}

function auth(raw: Table, problems: string[]): [Table, Table, Table, Table] {
  const a = section(raw['auth'] ?? {}, 'auth', problems);
  const cf = section(a['cloudflare'] || {}, 'auth.cloudflare', problems);
  const ta = section(a['tinyauth'] || {}, 'auth.tinyauth', problems);
  const nb = section(a['netbird'] || {}, 'auth.netbird', problems);
  delete a['cloudflare'];
  delete a['tinyauth'];
  delete a['netbird'];
  let mode = str(a['mode']) as AuthMode;
  if (!(mode in MODES)) {
    problems.push(`[auth] mode must be one of ${Object.keys(MODES).join(', ')}`);
    mode = 'none';
  }
  a['mode'] = mode;
  const [def, allowed] = MODES[mode];
  a['ingress'] ||= def;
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
  if (typeof a['admin_open_agents'] !== 'boolean') problems.push('[auth] admin_open_agents must be true or false');
  let domains = a['allow_domains'];
  if (!Array.isArray(domains) || !domains.every((d) => typeof d === 'string' && DOMAIN.test(d.toLowerCase()))) {
    problems.push('[auth] allow_domains must be a list of email domains, e.g. ["example.com"]');
    domains = [];
  }
  const list = domains as string[];
  if (list.length && mode !== 'cloudflare-access' && mode !== 'tinyauth') {
    problems.push(
      '[auth] allow_domains works with cloudflare-access and tinyauth (Tailscale: use the tailnet ACL; NetBird: ' +
        '[auth.netbird] users_group)',
    );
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
  if (typeof cf['tunnel_idp'] !== 'boolean') problems.push('[auth.cloudflare] tunnel_idp must be true or false');
  if (mode === 'cloudflare-access' && cf['tunnel_idp'] === true && cf['network'] !== 'private' && !cf['require_warp']) {
    problems.push('[auth.cloudflare] tunnel_idp is for network = "private" or require_warp (devices on the client)');
  }
  if (cf['team'] && !CLOUDFLARE_TEAM.test(str(cf['team']))) {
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
  if (mode === 'netbird') {
    netbird(nb, problems);
    if (nb['port'] === hubPort) problems.push('[auth.netbird] port and [auth] hub_port must differ');
  }
  return [a, cf, ta, nb];
}

export interface ResolveOptions {
  previous?: Record<string, number>; // previousSubnets of the last cluster.json
  state?: CompanionState;
  channels?: ChannelsState;
  ramBytes?: () => number; // for total_memory = "auto"
  shortHost?: (domain: string) => string; // for short_host = "": the domain's short name if this machine resolves it
  hostAgentUser?: (folder: string) => string; // for [host_agent] user unset: who it runs as ('' for root)
  warn?: (msg: string) => void;
}

// The validated, defaulted config; throws ConfigProblems listing every problem.
export function resolveCluster(raw: Table, opts: ResolveOptions = {}): ClusterConfig {
  const warn = opts.warn ?? (() => undefined);
  const problems: string[] = [];
  for (const k of Object.keys(raw).sort()) if (!SECTIONS.has(k)) problems.push(`unknown section [${k}]`);
  const c = section(raw['cluster'] ?? {}, 'cluster', problems);
  const [a, authCf, authTa, authNb] = auth(raw, problems);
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
  if (hub['t3_frontend_port'])
    hub['t3_frontend_port'] = port(hub['t3_frontend_port'], '[hub] t3_frontend_port', problems);
  if (hub['t3_frontend_https_port'])
    hub['t3_frontend_https_port'] = port(hub['t3_frontend_https_port'], '[hub] t3_frontend_https_port', problems);
  if (hub['t3_frontend_warp'] !== undefined && typeof hub['t3_frontend_warp'] !== 'boolean') {
    problems.push('[hub] t3_frontend_warp must be true or false');
  }
  if (hub['t3_frontend_version'] && !/^\d+\.\d+\.\d+(?:[-+][\w.]+)?$/.test(str(hub['t3_frontend_version']))) {
    problems.push('[hub] t3_frontend_version must be a T3 version like "0.1.16" ("" follows the agents)');
  }
  for (const key of ['bark_url', 'bark_public']) {
    if (hub[key] && !/^https?:\/\/[^\s/]+/.test(str(hub[key]))) {
      problems.push(`[hub] ${key} must be an http(s) address, e.g. "http://host.docker.internal:7192"`);
    }
  }
  const limits = section(raw['limits'] ?? {}, 'limits', problems);
  const android = section(raw['android'] ?? {}, 'android', problems);
  const ios = section(raw['ios'] ?? {}, 'ios', problems);
  if (typeof ios['enabled'] !== 'boolean') problems.push('[ios] enabled must be true or false');
  // the runtime is a folder name under shared/ios/runtimes, so it can't name a path
  if (typeof ios['runtime'] !== 'string' || !/^[\w][\w.-]*$/.test(ios['runtime'])) {
    problems.push('[ios] runtime must be a runtime folder name, e.g. "ios-27.2-24B8117-arm64"');
  }
  const gpu = section(raw['gpu'] ?? {}, 'gpu', problems);
  if (typeof gpu['enabled'] !== 'boolean') problems.push('[gpu] enabled must be true or false');
  const t3 = section(raw['t3'] ?? {}, 't3', problems);
  if (typeof t3['connect'] !== 'boolean') problems.push('[t3] connect must be true or false');
  const backups = section(raw['backups'] ?? {}, 'backups', problems);
  const alerts = section(raw['alerts'] ?? {}, 'alerts', problems);
  const watchdogLog = str(alerts['watchdog_log']);
  if (watchdogLog && !watchdogLog.startsWith('/')) problems.push('[alerts] watchdog_log must be an absolute path');
  const cloudflare = section(raw['cloudflare'] ?? {}, 'cloudflare', problems);
  if (!['auto', 'http2', 'quic'].includes(str(cloudflare['protocol']))) {
    problems.push('[cloudflare] protocol must be "http2", "quic" or "auto"');
  }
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
  if (updates['git_auth'] !== 'none' && updates['git_auth'] !== 'host-agent') {
    problems.push('[updates] git_auth must be "none" or "host-agent"');
  }
  if (updates['deps'] !== 'daily' && updates['deps'] !== 'off') {
    problems.push('[updates] deps must be "daily" or "off"');
  }
  const signersFile = str(updates['signers_file']);
  if (signersFile && !signersFile.startsWith('/')) problems.push('[updates] signers_file must be an absolute path');
  for (const key of ['agent_tools_hours', 'wait_hours']) {
    const v = updates[key];
    if (!isNumber(v) || v < 0) problems.push(`[updates] ${key} must be a number of hours (0 or more)`);
  }
  if (!str(updates['branch']).trim()) problems.push('[updates] branch must name a branch');
  const policy = section(raw['companion_policy'] ?? {}, 'companion_policy', problems);
  if (typeof policy['self_service'] !== 'boolean') {
    problems.push('[companion_policy] self_service must be true or false');
  }
  const cap = policy['max_per_agent'];
  if (!isInt(cap) || cap < 0) problems.push('[companion_policy] max_per_agent must be a whole number');
  images['registry'] = str(images['registry']).replace(/\/+$/, '');
  const mode = a['mode'] as AuthMode;

  const local = mode === 'tailscale' || mode === 'netbird' || mode === 'none';
  c['domain'] = hostname(c['domain'], '[cluster] domain', problems, true, local);
  c['hub_domain'] =
    mode === 'tailscale' || mode === 'netbird'
      ? hostname(c['hub_domain'] || c['domain'], '[cluster] hub_domain', problems, true, true)
      : hostname(c['hub_domain'], '[cluster] hub_domain', problems, true, local);
  c['coolify_domain'] = hostname(c['coolify_domain'], '[cluster] coolify_domain', problems, false);
  c['hooks_domain'] = hostname(c['hooks_domain'], '[cluster] hooks_domain', problems, false);
  const shortGiven = str(c['short_host']).trim().toLowerCase();
  if (shortGiven && !LABEL.test(shortGiven)) {
    problems.push(
      `[cluster] short_host ${repr(c['short_host'])} must be one name with no dots, e.g. "box" ("" finds it)`,
    );
  }
  let hosts = [
    str(c['domain']),
    str(c['coolify_domain']),
    str(c['hooks_domain']),
    mode === 'tinyauth' ? str(authTa['domain']) : '',
  ];
  if (mode !== 'tailscale' && mode !== 'netbird') hosts.push(str(c['hub_domain']));
  hosts = hosts.filter(Boolean);
  if (new Set(hosts).size !== hosts.length) {
    problems.push('domain, hub_domain, coolify_domain, hooks_domain and the tinyauth domain must all differ');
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
  if (typeof c['access_log'] !== 'boolean') problems.push('[cluster] access_log must be true or false');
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
    if (entry['gpu'] !== undefined && typeof entry['gpu'] !== 'boolean') {
      problems.push(`${where} (${aid}): gpu must be true or false`);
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
      ...(entry['gpu'] === true ? { gpu: true } : {}),
    });
  });
  const hubPublish = isInt(hub['publish']) ? hub['publish'] : 0;
  const published = [...agents.flatMap((x) => Object.values(x.publish)), ...(hubPublish ? [hubPublish] : [])];
  if (published.length) {
    port(hubPublish || 1, '[hub] publish', problems);
    const owners = new Set(agents.map((x) => x.owner));
    if ((mode !== 'tailscale' && mode !== 'netbird' && mode !== 'none') || owners.size > 1) {
      problems.push(
        'published ports (agents.publish, hub.publish) bypass the gate: they are allowed only ' +
          'with auth.mode "tailscale", "netbird" or "none" and a single owner',
      );
    }
    if (published.length !== new Set(published).size) problems.push('a published port is used twice');
  }
  // the T3 frontend: on (0 = off); it opens a host port only beside a published hub, and is given a tailnet HTTPS port
  // (t3FrontendAccess says how each mode reaches it)
  const t3FrontendOn = isInt(hub['t3_frontend_port']) ? hub['t3_frontend_port'] : 0;
  const t3FrontendPort = hubPublish ? t3FrontendOn : 0;
  const barkTaken = isInt(hub['bark_port']) ? hub['bark_port'] : 0;
  if (t3FrontendPort && [...published, barkTaken].includes(t3FrontendPort)) {
    problems.push('[hub] t3_frontend_port is already used by a published port or bark_port');
  }
  const throughEdge =
    (a['ingress'] === 'tailscale' || a['ingress'] === 'netbird') &&
    !(hubPublish && agents.length > 0 && agents.every((x) => 't3' in x.publish));
  const t3FrontendHttps =
    (isInt(hub['t3_frontend_https_port']) ? hub['t3_frontend_https_port'] : 0) ||
    (t3FrontendOn && throughEdge ? T3_FRONTEND_HTTPS_PORT : 0);
  const netbirdEdge = mode === 'netbird' && throughEdge;
  if (netbirdEdge && !authNb['address']) {
    problems.push("[auth.netbird] address is this machine's NetBird address (agentctl setup finds it)");
  }
  if (netbirdEdge && [...published, t3FrontendOn && t3FrontendHttps].includes(authNb['port'] as number)) {
    problems.push('[auth.netbird] port is already used by a published port or t3_frontend_https_port');
  }
  if (
    t3FrontendOn &&
    t3FrontendHttps &&
    [443, a['hub_port'], ...published, barkTaken, t3FrontendPort, ...(netbirdEdge ? [authNb['port']] : [])].includes(
      t3FrontendHttps,
    )
  ) {
    problems.push(
      '[hub] t3_frontend_https_port is already used by 443, hub_port, a published port, bark_port or [auth.netbird] port',
    );
  }
  // Cloudflare's private network serves the frontend (and the hub, for its frames) on two private addresses on port 80:
  // `t3_frontend_warp`, or the way before it, t3_frontend_https_port set there (doctor says to switch)
  const privateCloudflare = mode === 'cloudflare-access' && authCf['network'] === 'private';
  const warpSaid = hub['t3_frontend_warp'];
  if (warpSaid === true && !privateCloudflare) {
    problems.push(
      '[hub] t3_frontend_warp is for auth.mode "cloudflare-access" with [auth.cloudflare] network = "private"',
    );
  }
  const warpFromPort = warpSaid === undefined && privateCloudflare && t3FrontendHttps > 0;
  const t3FrontendWarp = Boolean(t3FrontendOn) && privateCloudflare && (warpSaid === true || warpFromPort);
  const slugs = new Map<string, string[]>();
  for (const o of new Set(agents.map((x) => x.owner).filter((o) => EMAIL.test(o)))) {
    slugs.set(person(o), [...(slugs.get(person(o)) ?? []), o]);
  }
  const taken = [...published, ...(barkTaken ? [barkTaken] : []), ...(t3FrontendPort ? [t3FrontendPort] : [])];
  const hostAgentCfg = hostAgent(raw['host_agent'] ?? {}, c, mode, taken, problems, opts.hostAgentUser ?? (() => ''));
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
  const listed = new Set([...owners, ...(a['admins'] as string[])]);
  for (const email of Object.keys(authNb['users'] as Record<string, string>)) {
    if (!listed.has(email)) problems.push(`[auth.netbird] users: ${email} is neither an owner nor an admin`);
  }
  if (agents.length > AGENTS_MAX) {
    problems.push(`at most ${AGENTS_MAX} agents (one /24 each in 10.207.0.0/16)`);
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
    companions.push({ name, display_name: str(comp['display_name']) || name, agent: str(comp['agent']) });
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
  const channels = channelsFromState(opts.channels ?? { channels: [] }, companions, warn);

  if (typeof backups['enabled'] !== 'boolean') problems.push('[backups] enabled must be true or false');
  if (!TIME.test(str(backups['time']))) problems.push('[backups] time must be HH:MM');
  if (!isInt(backups['keep_days']) || backups['keep_days'] < 1) {
    problems.push('[backups] keep_days must be a whole number of days, at least 1');
  }
  const recipient = str(backups['recipient']);
  if (recipient && !AGE_RECIPIENT.test(recipient)) {
    problems.push('[backups] recipient must be an age public key (age1 and 58 more characters) or empty');
  }
  const wsl = wslSection(raw['wsl'] ?? {}, problems, [str(backups['time']), str(updates['time'])]);
  const vols = volumes(raw['volumes'] ?? {}, data, agents, problems);
  const serviceMemory = size(limits['service_memory'], '[limits] service_memory', problems);
  const agentPids = limits['agent_pids'];
  if (!isInt(agentPids) || agentPids < 0) problems.push('[limits] agent_pids must be a whole number, 0 for no limit');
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
    wsl_disk_type: wsl.disk_type,
    auth: {
      mode,
      ingress: a['ingress'] as Ingress,
      admins: a['admins'] as string[],
      admin_open_agents: a['admin_open_agents'] === true,
      allow_domains: a['allow_domains'] as string[],
      cloudflare: {
        team: str(authCf['team']),
        audience: str(authCf['audience']),
        network: mode === 'cloudflare-access' ? network : '',
        require_warp: authCf['require_warp'] === true && mode === 'cloudflare-access',
        https: authCf['https'] === true && mode === 'cloudflare-access' && network === 'private',
      },
      tinyauth: { domain: mode === 'tinyauth' ? str(authTa['domain']) : '' },
      netbird: {
        management_url: str(authNb['management_url']),
        address: str(authNb['address']),
        port: authNb['port'] as number,
        interface: str(authNb['interface']),
        users_group: str(authNb['users_group']),
        admins_group: str(authNb['admins_group']),
        users: mode === 'netbird' ? (authNb['users'] as Record<string, string>) : {},
      },
      hub_port: a['hub_port'] as number,
    },
    hub_domain: str(c['hub_domain']),
    publish_address: str(c['publish_address']),
    hub: {
      publish: hubPublish,
      t3_frontend_port: t3FrontendOn,
      t3_frontend_https_port: t3FrontendOn ? t3FrontendHttps : 0,
      t3_frontend_warp: t3FrontendWarp,
      t3_frontend_warp_legacy: t3FrontendWarp && warpFromPort,
      t3_frontend_version: str(hub['t3_frontend_version']),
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
    hooks_domain: str(c['hooks_domain']),
    publish_via_gate: c['publish_via_gate'] === true,
    access_log: c['access_log'] === true,
    pair_domain: str(c['pair_domain']),
    short_host: shortGiven || (opts.shortHost?.(str(c['domain'])) ?? ''),
    short_host_set: Boolean(shortGiven),
    agents,
    defaults: { memory: defaultMemory, cpus: defaultCpus },
    storage: {
      mode: st['mode'] as ClusterJson['storage']['mode'],
      budget: str(st['budget']),
      pool_size: str(st['pool_size']),
      pool_image: str(st['pool_image']) || `${data}/disks/pool.img`,
      person_size: str(st['person_size']),
      host_reserve: str(st['host_reserve']),
      filesystem: st['filesystem'] as Filesystem,
    },
    limits: {
      total_memory: total,
      host_reserve: str(limits['host_reserve']),
      service_memory: serviceMemory,
      agent_pids: agentPids as number,
      throttle: { agent_gb: gb(defaultMemory), pool_gb: gb(total), io_psi_max: psi as number },
    },
    android: { enabled: Boolean(android['enabled']), system_image: str(android['system_image']) },
    ios: { enabled: ios['enabled'] === true, runtime: str(ios['runtime']) },
    gpu: { enabled: gpu['enabled'] === true },
    t3: { connect: t3['connect'] === true },
    backups: {
      enabled: backups['enabled'] as boolean,
      keep_days: backups['keep_days'] as number,
      time: str(backups['time']),
      recipient,
    },
    // unset on WSL: the events agentlab's own Windows watchdog writes (agentctl's wslhost.WATCHDOG_EVENTS)
    alerts: {
      watchdog_log:
        watchdogLog || (c['wsl_autostart'] && wsl.watchdog ? '/mnt/c/ProgramData/agentlab/watchdog.jsonl' : ''),
    },
    companions,
    channels,
    seed: seeds.map((x) => x.name),
    companion_policy: { self_service: policy['self_service'] as boolean, max_per_agent: cap as number },
    updates: {
      agentlab: updates['agentlab'] as 'off' | 'daily',
      time: str(updates['time']),
      branch: str(updates['branch']),
      agent_tools_hours: updates['agent_tools_hours'] as number,
      wait_hours: updates['wait_hours'] as number,
      on_busy: updates['on_busy'] as 'defer' | 'resume',
      git_auth: updates['git_auth'] as 'none' | 'host-agent',
      deps: updates['deps'] as 'daily' | 'off',
      signers_file: signersFile,
    },
    // Below: agentctl-only keys (file paths, never secrets), left out of cluster.json.
    cloudflare: {
      account_id: str(cloudflare['account_id']),
      zone: str(cloudflare['zone']),
      api_token_file: apiToken,
      acme_token_file: acmeToken,
      login_method: str(authCf['login_method']),
      client_session: str(authCf['client_session']),
      tunnel_idp: authCf['tunnel_idp'] === true && mode === 'cloudflare-access',
      protocol: cloudflare['protocol'] as TunnelProtocol,
    },
    coolify: { url: str(coolify['url']), token_file: coolifyToken, project: str(coolify['project']) },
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
    volumes: vols,
  };
}

const WINDOWS_PATH = /^[A-Za-z]:\\[^'"`\n\r]+$/;
const LINUX_MOUNT = /^\/[\w./-]*$/;
const WINDOWS_TASK = /^\\([^'"`\n\r\\]+\\)*[^'"`\n\r\\]+$/;

// [wsl] compact_time: "auto" is an hour before the first of the quiet times ([backups] and [updates] time).
function wslCompactTime(value: unknown, quiet: string[], problems: string[]): string {
  const v = str(value).toLowerCase();
  if (v !== 'auto') {
    if (!TIME.test(v)) problems.push('[wsl] compact_time must be HH:MM or "auto"');
    return v;
  }
  const minutes = quiet.filter((t) => TIME.test(t)).map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3)));
  const at = (Math.min(...minutes, 24 * 60) - 60 + 24 * 60) % (24 * 60);
  return `${String(Math.floor(at / 60)).padStart(2, '0')}:${String(at % 60).padStart(2, '0')}`;
}

// [wsl]: every value lands in a PowerShell script, so each is checked against what it may hold
function wslSection(given: unknown, problems: string[], quiet: string[]): WslCfg {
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
    compact_time: wslCompactTime(w['compact_time'], quiet, problems),
    disk_headroom: size(w['disk_headroom'], '[wsl] disk_headroom', problems),
    disk_type: wslDiskType(w['disk_type'], problems),
  };
}

function wslDiskType(value: unknown, problems: string[]): WslDiskType {
  const v = str(value);
  if ((WSL_DISK_TYPES as readonly string[]).includes(v)) return v as WslDiskType;
  problems.push(`[wsl] disk_type must be one of ${WSL_DISK_TYPES.join(', ')}`);
  return 'dynamic';
}

export const AGENT_HOME = '/home/agent'; // the agent user's home in the image
const VOLUME_KEYS = new Set(['target', 'source', 'read_only', 'owners', 'agents']);
const MOUNT_PATH = /^(\/[\w.@+-]+)+$/; // no ':' or ',' (Compose's separators), no spaces
// Where a volume may appear in an agent: its home, or folders the image leaves empty.
const TARGET_ROOTS = [AGENT_HOME, '/mnt', '/srv', '/data', '/shared'];
// In the home: the agent's own tools, sign-ins, settings, queue and logs, never covered by a volume.
const AGENT_STATE = ['.claude', '.codex', '.t3', '.config', '.local', '.bun', '.cache', '.ssh', '.android', 'logs'];
// Host folders a volume may never expose to a container.
const SYSTEM_SOURCES = [
  '/etc',
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/var/run',
  '/var/lib/docker',
  '/boot',
  '/root',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/opt/agentlab',
];

export function within(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder === '/' ? '/' : `${folder}/`);
}

// '~/x' -> '/home/agent/x'; anything else as given, with no trailing slash
function mountPath(value: string): string {
  const p = value.startsWith('~/') ? `${AGENT_HOME}/${value.slice(2)}` : value;
  return p.replace(/(.)\/+$/, '$1');
}

function badPath(p: string): boolean {
  return !MOUNT_PATH.test(p) || p.split('/').some((seg) => seg === '.' || seg === '..');
}

// [volumes]: each [volumes.<name>] a folder on the host and where it appears in the agents it is given to.
function volumes(given: unknown, data: string, agents: readonly Agent[], problems: string[]): VolumeCfg[] {
  if (!isTable(given)) {
    problems.push('[volumes] must be tables, one [volumes.<name>] each');
    return [];
  }
  const out: VolumeCfg[] = [];
  for (const [name, entry] of Object.entries(given)) {
    const where = `[volumes.${name}]`;
    if (!ID.test(name)) problems.push(`${where}: the name must be lowercase letters, digits and dashes`);
    if (!isTable(entry)) {
      problems.push(`${where} must be a table with at least target`);
      continue;
    }
    for (const k of Object.keys(entry)) if (!VOLUME_KEYS.has(k)) problems.push(`${where} unknown key ${repr(k)}`);
    const rawTarget = str(entry['target']);
    const target = mountPath(rawTarget);
    if (!rawTarget) problems.push(`${where} target is required, e.g. "~/.agents"`);
    else if (badPath(target) || !(rawTarget.startsWith('~/') || rawTarget.startsWith('/'))) {
      problems.push(
        `${where} target ${repr(rawTarget)} must be "~/..." or an absolute path (letters, digits, . _ - @ +)`,
      );
    } else if (target === AGENT_HOME || !TARGET_ROOTS.some((r) => within(target, r) && target !== r)) {
      problems.push(`${where} target ${repr(rawTarget)} must be inside ~/, /mnt, /srv, /data or /shared`);
    } else {
      const state = AGENT_STATE.find((s) => within(target, `${AGENT_HOME}/${s}`));
      if (state) problems.push(`${where} target ${repr(rawTarget)} would cover the agent's own ~/${state}`);
    }
    const own = 'source' in entry;
    const source = own ? str(entry['source']).replace(/(.)\/+$/, '$1') : `${data}/volumes/${name}`;
    if (own) {
      if (badPath(source)) {
        problems.push(`${where} source ${repr(source)} must be an absolute path (letters, digits, . _ - @ +)`);
      } else if (source === '/' || SYSTEM_SOURCES.some((s) => within(source, s))) {
        problems.push(`${where} source ${repr(source)} is a system folder`);
      } else if (within(source, data) && !within(source, `${data}/volumes`) && !within(source, `${data}/shared`)) {
        problems.push(`${where} source ${repr(source)}: inside ${data} only ${data}/volumes and ${data}/shared may be`);
      }
    }
    let readOnly = true;
    if ('read_only' in entry && typeof entry['read_only'] !== 'boolean') {
      problems.push(`${where} read_only must be true or false`);
    } else if (entry['read_only'] === false) readOnly = false;
    const list = (key: string, valid: (x: string) => boolean, what: string): string[] => {
      const v = entry[key] ?? [];
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
        problems.push(`${where} ${key} must be a list of ${what}`);
        return [];
      }
      const items = v.map((x) => (key === 'owners' ? x.toLowerCase() : x));
      for (const x of items) if (!valid(x)) problems.push(`${where} ${key}: ${repr(x)} is not ${what.slice(0, -1)}`);
      return items;
    };
    const owners = list('owners', (o) => agents.some((a) => a.owner === o), 'owners of an agent');
    const ids = list('agents', (i) => agents.some((a) => a.id === i), 'agent ids');
    const chosen = agents
      .filter((a) => (!owners.length && !ids.length) || owners.includes(a.owner) || ids.includes(a.id))
      .map((a) => a.id);
    const people = [...new Set(agents.filter((a) => chosen.includes(a.id)).map((a) => a.owner))].sort();
    // One person's agents never reach into another's: only a read-only volume may cross people.
    if (!readOnly && people.length > 1) {
      problems.push(
        `${where} is writable and goes to agents of ${people.length} people (${people.join(', ')}): a writable ` +
          "volume may only go to one person's agents (owners = [...]); share it read-only instead",
      );
    }
    out.push({ name, source, target, read_only: readOnly, agents: chosen, default_source: !own });
  }
  for (const [i, x] of out.entries()) {
    for (const y of out.slice(i + 1)) {
      if (within(x.target, y.target) || within(y.target, x.target)) {
        problems.push(`[volumes.${x.name}] and [volumes.${y.name}]: targets ${x.target} and ${y.target} overlap`);
      }
      if (within(x.source, y.source) || within(y.source, x.source)) {
        problems.push(`[volumes.${x.name}] and [volumes.${y.name}]: sources ${x.source} and ${y.source} overlap`);
      }
    }
  }
  return out;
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
      folder: dirname(ha.home),
      host: true,
    };
    out['host_agent'] = listed;
  }
  return out as unknown as ClusterJson & { host_agent?: HostAgentJson };
}
