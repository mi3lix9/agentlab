// The host agent ([host_agent]): T3 Code with Claude Code and Codex as root on the host, outside the containers, for
// admins. It runs the agent image's own processes (T3, the Accounts app, its queue, the account pool) under a
// supervisord of its own, so the hub shows it like an agent: its Sign-ins page, pool, connectors and pairing work the
// same way. Its sign-ins live only in its own root-only HOME and nothing it loads comes from a path a container can
// write. `apply` installs its tools and runs it as a systemd unit; turned off, the unit goes and its files stay. What
// it is made of (paths, rendered files, the rules for merging T3's settings) is here; the services do the work.
import { agentsPort, edgeScheme, hubUrls } from '@agentlab/platform/cluster';
import { serverArgs } from '@agentlab/platform/queue';
import type { Project } from '@agentlab/core/runtime';
import { dirname, join } from 'node:path';
import { release, render } from '@/features/stacks/index.ts';
import { HOST_AGENT_ADDRESS, HOST_AGENT_ID, type Cluster } from '@/core/config.ts';
import { BUN, HOST_VALKEY, RELEASE } from '@/features/setup/index.ts';
import { isObject, REPO, type Json } from '@/core/util.ts';

export const UNIT = 'agentlab-host-agent.service';
export const UNIT_PATH = `/etc/systemd/system/${UNIT}`;
// The agents' memory pool: the host agent runs in it, and so do the containers it starts.
export const POOL_SLICE = 'agentlab.slice';
// Set the slice by hand before the unit did; apply removes this one file.
export const DROP_IN_PATH = `/etc/systemd/system/${UNIT}.d/10-agents-pool.conf`;
export const CODEX_REQUIREMENTS = '/etc/codex/requirements.toml';
export const DOCKER = '/usr/bin/docker';
export const TOOLS_SCRIPT = join(REPO, 'host', 'hostagent', 'tools.sh');
export const CODE_INDEX_SCRIPT = join(REPO, 'host', 'hostagent', 'codebase-memory.sh');
export const WRAPPERS = ['agent-teamclaude', 'use-t3-threads']; // the image's scripts it runs by name
export const TOOLS: Record<string, string> = {
  claude: '.local/bin/claude',
  codex: '.bun/bin/codex',
  t3: '.local/bin/t3',
  teamclaude: '.bun/bin/teamclaude',
  'mcp-remote': '.bun/bin/mcp-remote',
};
export const SIGN_INS: Record<string, string> = {
  claude: '.claude/.credentials.json',
  codex: '.codex/auth.json',
  gh: '.config/gh/hosts.yml',
};
export const POOL_CONFIG = '.config/teamclaude.json';
// Auto mode, never full permission bypass; written once, the Accounts app only ever edits its own keys after.
export const CLAUDE_SETTINGS = { permissions: { defaultMode: 'auto' } };
// In its HOME: where its tools read their settings and the context file's pointer.
export const T3_SETTINGS = '.t3/userdata/settings.json';
export const T3_DB = '.t3/userdata/statev2.sqlite';
export const GITCONFIG = '.gitconfig';
export const CLAUDE_MD = '.claude/CLAUDE.md';
export const AGENTS_MD = '.codex/AGENTS.md';
export const APPLIED = 'applied.json'; // in its folder: what agentctl last set in its T3
export const SETTLED = 'host-agent';
export const IMAGE_CODEX_REQUIREMENTS = join(REPO, 'image', 'codex-requirements.toml');

// Its code index's codebase-memory-mcp keeps its indexes and settings here (CBM_CACHE_DIR). It refuses a cache under a
// folder neither root nor its user owns, and the host agent's HOME may sit under one (data = "/opt/homelab", owned by
// its person), so the cache lives in a folder root owns all the way up.
export const CODE_INDEX_CACHE = '/var/cache/agentlab/host-agent/codebase-memory-mcp';

// The files the host agent is made of that a run may point elsewhere (setup --root), and the code index's cache.
export interface HostPaths {
  unit: string;
  dropIn: string;
  codexRequirements: string;
  codeIndexCache: string;
}

export const LIVE_PATHS: HostPaths = {
  unit: UNIT_PATH,
  dropIn: DROP_IN_PATH,
  codexRequirements: CODEX_REQUIREMENTS,
  codeIndexCache: CODE_INDEX_CACHE,
};

export interface HostAgentStatus {
  enabled: boolean;
  active: boolean;
  url: string;
  full_url: string;
  tools: Record<string, boolean>;
  signed_in: Record<string, boolean>;
}

export function folder(cfg: Cluster): string {
  return dirname(cfg.host_agent.home);
}

export function path(cfg: Cluster): string {
  const home = cfg.host_agent.home;
  return `${home}/.local/bin:${home}/.bun/bin:${folder(cfg)}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
}

export function supervisorConf(cfg: Cluster): string {
  return `${folder(cfg)}/supervisord.conf`;
}

// Its own queue (the Accounts app's jobs), as an agent has one in its container: a socket only root reaches.
export function queueSocket(cfg: Cluster): string {
  return `${folder(cfg)}/run/queue.sock`;
}

export function queueDir(cfg: Cluster): string {
  return `${folder(cfg)}/queue`;
}

// Its code index's codebase-memory-mcp (the Accounts app's AGENT_CODEBASE_MEMORY): a folder per version, the pinned one
// linked from its bin only once it is installed, so its Claude Code and Codex never get a server that isn't there.
export function codeIndexLink(cfg: Cluster): string {
  return `${folder(cfg)}/bin/codebase-memory-mcp`;
}

export function codeIndexDir(cfg: Cluster, version: string): string {
  return `${folder(cfg)}/codebase-memory-mcp/${version}`;
}

// Why codebase-memory-mcp can't keep its settings in `cache` (`foreign`: the first folder above it that neither root nor
// its user owns), or ''.
export function codeIndexCacheProblem(
  cache: string,
  out: string,
  foreign: { path: string; uid: number } | null,
): string {
  const why = foreign ? `: ${foreign.path} is owned by uid ${foreign.uid}, and it takes only folders root owns` : '';
  return `codebase-memory-mcp refuses its cache ${cache} (${out.trim().slice(0, 120) || 'no output'})${why}`;
}

// The code index before it (repowise): its folder of versions and its link, removed once the new one is linked.
export function oldCodeIndex(cfg: Cluster): string[] {
  return [`${folder(cfg)}/bin/repowise`, `${folder(cfg)}/repowise`];
}

// The public keys its Accounts app checks the owner's approvals with (an agent's read-only mount, apply.approvalKeys).
export function approversDir(cfg: Cluster): string {
  return `${cfg.data}/${render.APPROVERS_DIR}/${HOST_AGENT_ID}`;
}

// What the image's processes read from the agent container's environment (render.agent), for the host; `builderEnv` is
// its builds' and checks' caches in the agents' pool (builder.env).
export function environment(
  cfg: Cluster,
  builderEnv: Record<string, string>,
  codeIndexCache: string = CODE_INDEX_CACHE,
): Record<string, string> {
  const ha = cfg.host_agent;
  return {
    HOME: ha.home,
    PATH: path(cfg),
    AGENT_ID: HOST_AGENT_ID,
    AGENT_OWNER: cfg.auth.admins[0] ?? '',
    AGENT_WORKSPACE: ha.workspace,
    AGENT_SUPERVISOR_CONF: supervisorConf(cfg),
    AGENT_T3_URL: `http://${ha.address}:${ha.port}`,
    ACCOUNTS_BIND: HOST_AGENT_ADDRESS, // the edge network's side on the host: the hub reaches it there
    AGENTLAB_DOMAIN: cfg.domain,
    AGENTLAB_HUB_URL: hubUrls(cfg).full,
    AGENTLAB_SCHEME: edgeScheme(cfg),
    AGENTLAB_AGENTS_PORT: agentsPort(cfg),
    AGENTLAB_PUBLISHED: `t3=${ha.port}`,
    AGENTLAB_PUBLISHED_HUB: cfg.hub.publish ? String(cfg.hub.publish) : '',
    AGENTLAB_AUTH_MODE: cfg.auth.mode,
    AGENTLAB_QUEUE: queueSocket(cfg),
    AGENT_CODEBASE_MEMORY: codeIndexLink(cfg),
    CBM_CACHE_DIR: codeIndexCache,
    AGENT_APPROVERS: approversDir(cfg),
    TEAMCLAUDE_DISABLE_AUTOUPDATE: '1',
    // agent_tools_hours = 0: its Claude Code does not update itself either (the agents' image always sets this)
    ...(cfg.updates.agent_tools_hours === 0 ? { DISABLE_AUTOUPDATER: '1' } : {}),
    TZ: cfg.timezone,
    ...builderEnv,
  };
}

// The image's supervisord.conf, cut to what the host agent runs: T3, the Accounts app, its queue and the pool.
export function supervisord(cfg: Cluster, env: Record<string, string>): string {
  const ha = cfg.host_agent;
  const home = ha.home;
  const runDir = `${folder(cfg)}/run`;
  const environments = Object.entries(env)
    .map(([k, v]) => `${k}="${v}"`)
    .join(',');
  const valkey = serverArgs(queueSocket(cfg), queueDir(cfg))
    .map((a) => (a === '' ? '""' : a))
    .join(' ');
  return (
    '; agentlab: the host agent ([host_agent] in cluster.toml), written by agentctl apply.\n' +
    '[supervisord]\n' +
    'nodaemon=true\n' +
    `logfile=${home}/logs/supervisord.log\n` +
    `pidfile=${runDir}/supervisord.pid\n` +
    `environment=${environments}\n` +
    '\n' +
    '[unix_http_server]\n' +
    `file=${runDir}/supervisor.sock\n` +
    'chmod=0700\n' +
    '\n' +
    '[rpcinterface:supervisor]\n' +
    'supervisor.rpcinterface_factory = supervisor.rpcinterface:make_main_rpcinterface\n' +
    '\n' +
    '[supervisorctl]\n' +
    `serverurl=unix://${runDir}/supervisor.sock\n` +
    '\n' +
    '[program:queue]\n' +
    `command=${HOST_VALKEY} ${valkey}\n` +
    'priority=10\n' +
    'autorestart=true\n' +
    `stdout_logfile=${home}/logs/queue.log\n` +
    'redirect_stderr=true\n' +
    '\n' +
    '[program:t3]\n' +
    `command=${home}/.local/bin/t3 serve --host ${ha.address} --port ${ha.port}\n` +
    `directory=${ha.workspace}\n` +
    'autorestart=true\n' +
    'startretries=1000\n' + // its address may come up after boot (a VPN's)
    `stdout_logfile=${home}/logs/t3.log\n` +
    'redirect_stderr=true\n' +
    '\n' +
    '[program:accounts]\n' +
    `command=${BUN} ${RELEASE}/${release.entry('accounts')}\n` +
    `directory=${ha.workspace}\n` +
    'autorestart=true\n' +
    'startretries=1000\n' + // the edge network's address exists once Docker has started
    `stdout_logfile=${home}/logs/accounts.log\n` +
    'redirect_stderr=true\n' +
    '\n' +
    '; Its own account pool (TeamClaude, 127.0.0.1:3456 on the host), started by the Accounts app once it holds an\n' +
    '; account, as in an agent.\n' +
    '[program:pool]\n' +
    `command=${folder(cfg)}/bin/agent-teamclaude server --headless\n` +
    'autostart=false\n' +
    'autorestart=true\n' +
    `stdout_logfile=${home}/logs/pool.log\n` +
    'stdout_logfile_maxbytes=5MB\n' +
    'redirect_stderr=true\n'
  );
}

// Its docker, in its bin (on its PATH before /usr/bin): a container it runs or creates joins the agents' pool.
export function dockerShimPath(cfg: Cluster): string {
  return `${folder(cfg)}/bin/docker`;
}

// What a container the host agent starts gets: the agents' pool, its own ceiling with no swap, and the OOM killer's
// first pick should the host run short anyway.
export const SHIM_CAP = `--cgroup-parent=${POOL_SLICE} --memory=6g --memory-swap=6g --oom-score-adj=800`;

export function dockerShim(): string {
  const pool = SHIM_CAP; // a container's memory flag given after these wins, so the host agent can still ask for more
  return (
    '#!/bin/bash\n' +
    `# agentlab: the host agent's docker, written by agentctl apply: containers it creates join ${POOL_SLICE},\n` +
    '# capped at 6 GB with no swap.\n' +
    'case "$1" in\n' +
    `  run|create) cmd=$1; shift; exec ${DOCKER} "$cmd" ${pool} "$@" ;;\n` +
    '  container)\n' +
    '    case "$2" in\n' +
    `      run|create) cmd=$2; shift 2; exec ${DOCKER} container "$cmd" ${pool} "$@" ;;\n` +
    '    esac ;;\n' +
    'esac\n' +
    "# builds run in BuildKit's own container, outside the memory pool\n" +
    `exec ${DOCKER} "$@"\n`
  );
}

export function unit(cfg: Cluster): string {
  const ha = cfg.host_agent;
  return (
    '# agentlab: the host agent ([host_agent] in cluster.toml), written by agentctl apply.\n' +
    '[Unit]\n' +
    `Description=agentlab: host agent (T3 on ${ha.address}:${ha.port})\n` +
    'Wants=network-online.target\n' +
    'After=network-online.target docker.service\n' +
    'StartLimitIntervalSec=0\n' +
    '\n' +
    '[Service]\n' +
    `ExecStart=/usr/bin/supervisord -n -c ${supervisorConf(cfg)}\n` +
    `Slice=${POOL_SLICE}\n` +
    `CPUWeight=${ha.cpu_weight}\n` +
    (ha.user ? `User=${ha.user}\n` : '') + // rootless: it and everything it starts run as this user
    'Restart=always\n' +
    'RestartSec=5\n' +
    'Nice=5\n' +
    'KillMode=mixed\n' +
    'TimeoutStopSec=30\n' +
    '\n' +
    '[Install]\n' +
    'WantedBy=multi-user.target\n'
  );
}

// On the full name: a paired app keeps this address, so it must not depend on the device's search domains.
export function url(cfg: Cluster): string {
  return `http://${cfg.domain}:${cfg.host_agent.port}`;
}

// What people are shown: on the short tailnet name when there is one.
export function shortUrl(cfg: Cluster): string {
  return `http://${cfg.short_host || cfg.domain}:${cfg.host_agent.port}`;
}

// Each sign-in, its own (`present`: whether its file is there) or through its pool (an account in TeamClaude counts for
// Claude or Codex); `pool` is the pool's parsed config.
export function signIns(present: Record<string, boolean>, pool: unknown): Record<string, boolean> {
  const out = { ...present };
  const list = isObject(pool) ? pool['accounts'] : undefined;
  const accounts = Array.isArray(list) ? (list as unknown[]) : [];
  for (const a of accounts) {
    if (isObject(a) && !a['disabled']) out[a['provider'] === 'codex' ? 'codex' : 'claude'] = true;
  }
  return out;
}

// T3's defaults for new chats as [host_agent] sets them (settings.json keys).
export function t3Defaults(cfg: Cluster): Json {
  const ha = cfg.host_agent;
  const out: Json = {};
  if (ha.model) out['defaultModelSelection'] = { instanceId: instanceOf(ha.model), model: ha.model };
  out['defaultRuntimeMode'] = ha.runtime_mode;
  out['defaultThreadEnvMode'] = ha.thread_mode;
  return out;
}

// T3's provider instance for a model id: Claude's models run in Claude Code, the rest in Codex.
export function instanceOf(model: string): string {
  return model.startsWith('claude') ? 'claudeAgent' : 'codex';
}

export interface Merged {
  settings: Json;
  set: string[];
  kept: string[]; // keys the person changed in T3 since agentctl last set them
}

// The defaults over T3's settings, except a key the person changed since agentctl last set it (`last`); full access
// is never kept, the host agent being root.
export function mergeT3(current: Json, desired: Json, last: Json): Merged {
  const settings: Json = { ...current };
  const set: string[] = [];
  const kept: string[] = [];
  for (const [key, want] of Object.entries(desired)) {
    const have = current[key];
    if (Bun.deepEquals(have, want)) continue;
    const theirs = have !== undefined && !(key in last && Bun.deepEquals(have, last[key]));
    if (theirs && !(key === 'defaultRuntimeMode' && have === 'full-access')) {
      kept.push(key);
      continue;
    }
    settings[key] = want;
    set.push(key);
  }
  return { settings, set, kept };
}

// What agentctl last set in the host agent's T3: its defaults and the projects it added.
export interface Applied {
  t3: Json;
  projects: string[];
}

export function appliedPath(cfg: Cluster): string {
  return `${folder(cfg)}/${APPLIED}`;
}

// The Applied in applied.json's parsed object.
export function parseApplied(got: Json): Applied {
  const t3 = isObject(got['t3']) ? got['t3'] : {};
  const projects = Array.isArray(got['projects']) ? got['projects'].filter((p) => typeof p === 'string') : [];
  return { t3, projects };
}

export type LiveProject = Project;

// The writable mount `path` is in ('' when none): a path the host agent must never load anything from; `real` resolves a
// link.
export function insideWritable(path: string, writable: string[], real: (path: string) => string): string {
  for (const p of new Set([path, real(path)])) {
    const hit = writable.find((m) => p === m || p.startsWith(m.endsWith('/') ? m : `${m}/`));
    if (hit) return hit;
  }
  return '';
}

// [host_agent] projects and context a container could write, with the mount that makes them so.
export function unsafePaths(cfg: Cluster, writable: string[], real: (path: string) => string): [string, string][] {
  const ha = cfg.host_agent;
  const paths = [...ha.projects.map((p) => p.path), ...(ha.context ? [ha.context] : [])];
  return paths.map((p): [string, string] => [p, insideWritable(p, writable, real)]).filter(([, m]) => m);
}

// The tools that start helpers of their own; the agent image blocks them in managed-settings.json and its Codex requirements.
export const SUBAGENT_TOOLS = ['Agent', 'Task', 'TeamCreate'];
const SUBAGENT_MATCHER = `^(${SUBAGENT_TOOLS.join('|')})$`;

// Its Claude Code settings with the image's block on built-in subagents (the image sets it in managed-settings.json):
// deny rules take the tools away, the hook sends a model that still reaches them to T3. undefined when it is all there
// already or the file isn't JSON (left as it is).
export function claudeSettings(current: string | undefined, hook: string): string | undefined {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(current ?? '{}') as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const permissions = (doc['permissions'] ?? {}) as Record<string, unknown>;
  const deny = Array.isArray(permissions['deny']) ? (permissions['deny'] as unknown[]) : [];
  const missingDeny = SUBAGENT_TOOLS.filter((tool) => !deny.includes(tool));
  const hooks = (doc['hooks'] ?? {}) as Record<string, unknown>;
  const pre = Array.isArray(hooks['PreToolUse']) ? (hooks['PreToolUse'] as unknown[]) : [];
  const hooked =
    JSON.stringify(pre).includes(JSON.stringify(SUBAGENT_MATCHER)) &&
    JSON.stringify(pre).includes(JSON.stringify(hook));
  if (!missingDeny.length && hooked) return undefined;
  const entry = { matcher: SUBAGENT_MATCHER, hooks: [{ type: 'command', command: hook, timeout: 5 }] };
  doc['permissions'] = { ...permissions, deny: [...deny, ...missingDeny] };
  doc['hooks'] = { ...hooks, PreToolUse: hooked ? pre : [...pre, entry] };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

const CODEX_REQUIREMENTS_MARK = "# Codex's managed requirements";

// Whether the Codex requirements file (`current`) is there for agentctl to write: absent, or one it wrote before.
export function ownsCodexRequirements(current: string | undefined): boolean {
  return current === undefined || current.startsWith(CODEX_REQUIREMENTS_MARK);
}

// The image's Codex requirements (`image`: its file; subagent tools off, hook to T3) with the hook at the host agent's
// link.
export function codexRequirementsFrom(hook: string, image: string): string {
  return image.replace('/usr/local/bin/use-t3-threads', hook);
}

// ~/.claude/CLAUDE.md imports the context file; Codex's AGENTS.md (no imports) says to read it.
export function claudeMd(current: string | undefined, context: string): string {
  const line = `@${context}`;
  if (current === undefined) return `${line}\n`;
  if (current.split('\n').some((l) => l.trim() === line)) return current;
  return `${line}\n\n${current}`;
}

export function agentsMd(current: string | undefined, context: string): string {
  const line = `At the start of every session read ${context}.`;
  if (current === undefined) return `# Host agent\n\n${line}\n`;
  if (current.includes(context)) return current;
  return `${current.replace(/\n*$/, '\n')}\n${line}\n`;
}

// Restarts the host agent; moving to another slice takes a stop and a start.
export function bounce(moving: boolean): string {
  return moving ? `systemctl stop ${UNIT}; exec systemctl start ${UNIT}` : `exec systemctl restart ${UNIT}`;
}

// A transient unit, outside the host agent's cgroup, that restarts the host agent once process pid is gone.
export function restartAfterExit(pid: number, moving = false): string[] {
  return [
    'systemd-run',
    '--collect',
    '--quiet',
    `--unit=agentlab-host-agent-restart-${pid}`,
    '--description=agentlab: restart the host agent after agentctl',
    '-p',
    'Slice=agentlab.slice',
    '-p',
    'MemoryMax=64M',
    '-p',
    'MemorySwapMax=0',
    'sh',
    '-c',
    `while kill -0 ${pid} 2>/dev/null; do sleep 1; done; ${bounce(moving)}`,
  ];
}

export interface SetupOptions {
  dry: boolean;
  root: string; // '' for the real host; else a folder everything is written under, with systemd left alone
}

// Whether a cgroup path (/proc/self/cgroup's lines) is the host agent's unit.
export function inUnitCgroup(cgroupFile: string): boolean {
  return cgroupFile.split('\n').some((line) => line.endsWith(`/${UNIT}`) || line.includes(`/${UNIT}/`));
}

// Time a step may take before it is worth saying (a host agent that needs nothing should take no time).
export const SLOW_S = 1;

// A host agent started by this run takes a while to answer (T3 makes its database first): polled every 2 s for 3 min.
export const ACCOUNTS_POLL_S = 2;
export const ACCOUNTS_POLLS = 90;
