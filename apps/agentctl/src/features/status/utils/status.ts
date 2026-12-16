// What `agentctl status` shows: the shape of its result, and how it words the facts it collects.
import type { JobView } from '@agentlab/core';
import { type Budget, gb, type Level, overCap } from '@agentlab/core/storage';
import { minutesAgo } from '@agentlab/core/text-rules';
import { agentsUrl, hubUrls } from '@agentlab/platform/cluster';
import type { Cluster } from '@/core/config.ts';
import { isObject, type Json } from '@/core/util.ts';
import type { deps } from '@/features/deps/index.ts';
import type { hostagent } from '@/features/host-agent/index.ts';
import type { UpdateRecord } from '@/features/updates/index.ts';

export interface ContainerState {
  state: string; // Docker's State.Status (running, exited, ...), or 'absent'
  health: string; // Docker's State.Health.Status, or ''
  container: string;
  why?: string; // while unhealthy: what its last health check printed
}

export interface OwnStatus {
  status?: string; // the companion's own status.json state
  error?: string;
}

export interface AgentStatus extends ContainerState {
  id: string;
  owner: string;
  memory_limit: string;
  disk_used_gib: number | null;
  disk_size_gib: number | null;
  disk_fs: string; // as mounted ('' for the host's own disk), with when it became btrfs
  stored_gib: number | null; // its folder on disk at the watcher's last scan, as the hub's Storage screen shows
  memory?: string; // filled in once docker stats has run
}

export interface CompanionStatus extends ContainerState, OwnStatus {
  name: string;
  agent: string;
}

// The Python Docket's files in an agent's home: nobody used that Docket, so they are a person's to delete.
export interface OldDocket {
  agent: string;
  paths: string[];
}

export interface Status {
  core: Record<string, string>; // service -> 'running healthy', 'absent', ...
  agents: AgentStatus[];
  companions: CompanionStatus[];
  conversions?: Record<string, string>; // disk -> its btrfs conversion line, while one is under way
  budget?: Budget | null; // the disk budget as the watcher last measured it
  update?: UpdateRecord;
  companion_templates?: Json; // template's state file: companion name -> its template record
  stall?: string; // while the server stalls under its VM (the watcher's last verdict)
  host_agent?: hostagent.HostAgentStatus;
  dependencies?: deps.Dependencies & { line: string };
  jobs?: JobView[] | null; // the host queue's failed, running and retrying jobs; null when it can't be reached
  old_docket?: OldDocket[];
}

// Where the Python Docket kept its things, relative to the agent's home.
export const OLD_DOCKET: [folder: string, name: string][] = [
  ['.local/state/agent', 'docket'],
  ['.config/agent', 'docket.json'],
  ['.config/agent', 'docket-personas.json'],
  ['.config/agent', 'linear-key'],
];

export const round1 = (n: number): number => Math.round(n * 10) / 10;

// The State of `docker inspect <id>`'s output ({} when it is no inspect of a container).
export const stateIn = (out: string): Json => {
  try {
    const got: unknown = JSON.parse(out);
    const first: unknown = Array.isArray(got) ? got[0] : undefined;
    return isObject(first) && isObject(first['State']) ? first['State'] : {};
  } catch {
    return {};
  }
};

// A container's state and health from its inspected State.
export const containerState = (info: Json, container: string): ContainerState => {
  const health = isObject(info['Health']) ? info['Health']['Status'] : '';
  const state: ContainerState = {
    state: typeof info['Status'] === 'string' ? info['Status'] : '',
    health: typeof health === 'string' ? health : '',
    container,
  };
  const why = state.health === 'unhealthy' ? lastCheck(info) : '';
  return why ? { ...state, why } : state;
};

// What the last health check of a container printed, on one line (the end of it).
export const lastCheck = (info: Json): string => {
  const log = isObject(info['Health']) ? info['Health']['Log'] : undefined;
  const last: unknown = Array.isArray(log) ? log.at(-1) : undefined;
  const out = isObject(last) && typeof last['Output'] === 'string' ? last['Output'] : '';
  return out.replace(/\s+/g, ' ').trim().slice(-200);
};

// Container id -> memory in use, from `docker stats --format '{{.ID}}\t{{.MemUsage}}'`.
export const memoryRows = (out: string): Map<string, string> => {
  const rows = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [id, use] = line.split('\t');
    if (id !== undefined && use !== undefined) rows.set(id, use);
  }
  return rows;
};

export const day = (seconds: number): string => {
  const d = new Date(seconds * 1000);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// The agent's disk's filesystem as mounted: 'btrfs (converted 2026-12-01)' once its conversion finished.
export const fsLabel = (fs: string, done: { state?: string; at?: unknown } | null): string =>
  done?.state === 'done' && typeof done.at === 'number' ? `${fs} (converted ${day(done.at)})` : fs;

// What status shows of the companion's own status.json (an exited container that isn't configured yet is waiting,
// not broken); nothing when it is unreadable.
export const own = (statusJson: Json | null): OwnStatus => {
  if (statusJson === null) return {};
  const state = statusJson['state'];
  const error = statusJson['error'];
  return { status: typeof state === 'string' ? state : '', error: typeof error === 'string' ? error : '' };
};

export const jobLine = (j: JobView): string => {
  const tries = j.attempts > 1 ? ` (${j.attempt} of ${j.attempts})` : '';
  if (j.state === 'failed') return `failed: ${j.title}: ${j.failedReason ?? ''}`.trimEnd();
  if (j.state === 'retrying') return `retrying: ${j.title}${tries}${j.failedReason ? `: ${j.failedReason}` : ''}`;
  return `${j.state}: ${j.title}`;
};

export const budgetLine = (b: Budget, now = Date.now() / 1000): string => {
  const over = overCap(b).map((p) => p.label.toLowerCase());
  const said = (l: Level): string =>
    l === 'block' ? ', new builds and heavy jobs paused' : l === 'warn' ? ', nearly full' : '';
  const wsl = b.wsl ? `; WSL disk ${gb(b.wsl.free)} free of ${gb(b.wsl.size)}${said(b.wsl.level)}` : '';
  return (
    `${gb(b.used)} of ${gb(b.budget)} (${b.pct}%${said(b.pool)})${wsl}, ` +
    `measured ${minutesAgo((now - b.at) * 1000)}` +
    (over.length ? `; past their share: ${over.join(', ')}` : '')
  );
};

// The cluster and where its hub is, on the short tailnet name with the full one beside it.
export const headline = (cfg: Cluster): string => {
  const hub = hubUrls(cfg);
  const agents = cfg.hub.publish ? '' : `  ${agentsUrl(cfg)}`; // published agents are on ports of their own
  return `${cfg.name}${agents}  hub ${hub.url}${hub.full === hub.url ? '' : `  (full name ${hub.full})`}`;
};

// A status line for an agent.
export const agentLine = (a: AgentStatus): string => {
  const disk = a.disk_size_gib ? `${a.disk_used_gib}/${a.disk_size_gib} GiB` : 'missing';
  const mine = a.stored_gib === null ? '-' : `${a.stored_gib} GiB`;
  const state = `${a.state} ${a.health}`.trim();
  return (
    `  ${a.id.padEnd(14)} ${state.padEnd(18)} mem ${(a.memory || '-').padEnd(22)} disk ${disk.padEnd(16)} ` +
    `${a.disk_fs.padEnd(6)} stores ${mine.padEnd(10)} ${a.owner}${whyLine(a)}`
  );
};

// The line under an unhealthy container, saying why.
export const whyLine = (c: ContainerState): string => (c.why ? `\n    unhealthy: ${c.why}` : '');
