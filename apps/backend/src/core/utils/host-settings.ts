// Where the host's files are and how often it looks; the cluster's data folder decides most of it.
import { dirname, join } from 'node:path';
import { WARN_AT } from '@agentlab/core/storage';
import { HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';

export const CLUSTER_PATH = process.env['AGENTLAB_CLUSTER'] ?? '/srv/agentlab/rendered/cluster.json';
export const RELEASE = join(import.meta.dir, '..', '..', '..', '..', '..'); // the release folder this runs from (the repo's tree)
export const MAIN = join(import.meta.dir, '..', '..', 'entry', 'host.ts'); // the host program, which a chore's unit runs again
export const AGENTCTL = process.env['AGENTLAB_AGENTCTL'] ?? join(RELEASE, 'cli', 'agentctl');
export const QUEUE_SOCKET = process.env['AGENTLAB_QUEUE'] ?? '/run/agentlab/queue.sock';
// the release the dependency upgrade starts from (agentctl's `current` link)
export const CURRENT_RELEASE = process.env['AGENTLAB_RELEASE'] ?? '/opt/agentlab/releases/current';
// the host's own Valkey (host/install/15-valkey.sh): the dependency job's queue tests each start one of their own
export const HOST_VALKEY = process.env['AGENTLAB_VALKEY'] ?? '/opt/agentlab/valkey/valkey-server';
// the registry of secret files and what to do when one changes (agentctl's, in @agentlab/platform/cluster)
// a path, never a module lookup: a service imports this file at start, and a missing map only fails the secrets check
export const SECRETS_MAP =
  process.env['AGENTLAB_SECRETS_MAP'] ?? join(RELEASE, 'packages', 'platform', 'src', 'cluster', 'secrets-map.json');

export const ALERT_LEVELS = [80, 90, 95] as const; // % full
export const REARM_BELOW = 5; // points below a level before it alerts again
export const JANITOR_AT = WARN_AT; // % full: the cleanup runs now rather than at its next scheduled time, before agents are told
export const SCAN_EVERY_MS = 3 * HOUR_MS; // per-folder breakdown of what each agent stores
export const SCAN_HOLD_MS = 24 * HOUR_MS; // how old the breakdown may get while the server is busy
export const SCAN_MIN_BYTES = 200_000_000; // smaller folders are left out of the breakdown
export const SCAN_DEPTH = 4; // deep enough to name what fills a folder (home/.local/share/docker)
export const BUDGET_EVERY_MS = 10 * MINUTE_MS; // the disk budget ([storage] budget) is measured again this often, and after a cleanup

// Alerts to admins' phones (watch/alerts.ts): how often it looks, and when memory counts as under pressure.
export const ALERTS_EVERY_MS = 15_000;
export const MEMORY_SOME_AVG10 = 20; // % of the last 10 s some task stalled on memory (PSI)
export const MEMORY_FULL_AVG10 = 5; // % of the last 10 s every task stalled on memory
export const MEMORY_AVAILABLE_MIN = 10; // % of RAM available; earlyoom acts at 6
export const MEMORY_STALL_MIN = 1; // % of the last 10 s a cgroup stalled, to count as stalling
export const MEMORY_CAPPED_AT = 0.95; // of its memory.max, a cgroup is at its own limit
export const MEMORY_CAPPED_SHARE = 0.75; // of the stall in cgroups at their own limit, it is not host pressure
export const ALERT_BACKLOG_MS = 30 * MINUTE_MS; // older restarts and watchdog firings than this, found on a first look, stay quiet
export const NOTICES_KEPT = 50;

export const CHECK_EVERY_MS = 30_000;
export const REQUEST_POLL_MS = 1000;
export const EVENTS_KEPT = 1000;
export const LOG_TAIL_LINES = 400;
export const JOB_LOG_TAIL = 64 * 1024;
export const AGENT_UID = 1000;

export interface Paths {
  data: string;
  watch: string; // the watcher's files, read through the host API
  secrets: string;
  rendered: string;
  compose: string;
  state: string; // agentctl's state files (conversions, deps)
  disks: string;
  companions: string;
  throttle: string; // the throttle's learned peaks
  socket: string; // the host API
}

export function pathsOf(data: string): Paths {
  return {
    data,
    watch: join(data, 'hub', 'watch'),
    secrets: join(data, 'secrets'),
    rendered: join(data, 'rendered'),
    compose: join(data, 'rendered', 'compose'),
    state: join(data, 'state'),
    disks: join(data, 'disks'),
    companions: join(data, 'companions'),
    throttle: join(data, 'hub', 'throttle'),
    socket: join(data, 'hub', 'host.sock'),
  };
}

// The data folder when cluster.json doesn't name one: the folder above rendered/.
export function dataFallback(clusterPath = CLUSTER_PATH): string {
  return dirname(dirname(clusterPath));
}
