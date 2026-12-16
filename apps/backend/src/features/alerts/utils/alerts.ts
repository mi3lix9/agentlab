// Alerts to the admins' phones, before things die: memory pressure, a container autoheal restarted, a service down, the
// out-of-band watchdog having restarted the host, the disk budget or an agent's disk filling up (whose agents are also
// told in their T3). Each incident (a key: 'memory', 'autoheal:<container>', ...) runs
// its own machine, ok → pressure → alerted → clearing → recovered → ok, persisted in alerts.json; entering alerted or
// recovered writes one notice there (the hub pushes it) and a line in the activity log. One alert per incident, one
// recovery note when it clears. These are the rules and what a sensor's reading says; the sensors are in
// applier.service.ts and files.service.ts.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { AGENT_STACK, COMPANION_STACK, displayName, type ClusterJson } from '@agentlab/platform/cluster';
import { gigabytes, GIB } from '@agentlab/core/size-rules';
import { STALL_TITLE, stallText, type StallVerdict } from '@agentlab/core/stall-rules';
import type { AlertKind, AlertNotice, Container, Containers, Usage } from '@agentlab/core/host';
import * as disk from '@agentlab/core/storage';
import { capitalize } from '@agentlab/core/text-rules';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import type { Tell } from '@/core/host-context.ts';
import { fresh, KINDS, step, type AlertEvent, type Persisted } from '@/features/alerts/machine.ts';
import {
  ALERT_BACKLOG_MS,
  MEMORY_AVAILABLE_MIN,
  MEMORY_CAPPED_AT,
  MEMORY_CAPPED_SHARE,
  MEMORY_FULL_AVG10,
  MEMORY_SOME_AVG10,
  MEMORY_STALL_MIN,
  NOTICES_KEPT,
  REARM_BELOW,
} from '@/core/utils/host-settings.ts';
import { now } from '@/core/utils/clock.ts';
import { sharesOf, type Share } from '@/features/storage/index.ts';

export interface Text {
  title: string;
  body: string;
}

// What a sensor saw of one incident now, with what to say if it alerts or recovers on it.
export interface Reading {
  key: string;
  kind: AlertKind;
  event: AlertEvent['type'];
  alert: Text;
  recovered: Text;
  quiet?: boolean; // its alert is not urgent, and its recovery is not worth a push
  tell?: Tell; // agents told in their T3 when it alerts
}

export interface AlertsFile {
  machines: Record<string, Persisted & { kind: AlertKind }>;
  notices: AlertNotice[];
  autoheal: { offset: number };
  watchdog: { seen: number | null }; // the newest firing already reported (epoch ms)
  names: Record<string, Who>; // by container, worked out when its incident started, kept while it is open
  chats: Record<string, string>; // the T3 chat a notice started, by `<agent>:<alert kind>`: later notices of its kind go there while it is open
}

// The file as alerts.json has it (missing parts filled in).
export function loadFile(raw: unknown): AlertsFile {
  const file = raw as Partial<AlertsFile> | undefined;
  return {
    machines: file?.machines ?? {},
    notices: file?.notices ?? [],
    autoheal: file?.autoheal ?? { offset: 0 },
    watchdog: file?.watchdog ?? { seen: null },
    names: file?.names ?? {},
    chats: file?.chats ?? {},
  };
}

// A container as the owner knows it, and whether it is an agent (its chats are what a restart touches).
export interface Who {
  name: string;
  agent: boolean;
  foreign?: true; // not agentlab's (a check's container, a throwaway docker run): no memory-limit alert
}

export interface Seen {
  stack?: string; // containers.json's
  service?: string;
  labels?: Record<string, string>; // Docker's, while the container exists
}

const COMPOSE_SERVICE = 'com.docker.compose.service';
const CHECK_LABEL = 'agentlab.check'; // scripts/check.sh and apps/web/test.sh label their containers with it
const CORE_SERVICES = new Set(['edge', 'gate', 'hub']);
const OWN_STACKS: Readonly<Record<string, string>> = { 'agentlab-docket': 'docket', 'agentlab-bark': 'bark' };
const CHANNELS_STACK = 'agentlab-channels-';
const SERVICE_NAMES: Readonly<Record<string, string>> = { files: 'File Browser' };

const whose = (owner: string): string => (owner.endsWith('s') ? `${owner}'` : `${owner}'s`);
export const plain = (name: string): Who => ({ name, agent: false });
export const foreign = (name: string): Who => ({ name, agent: false, foreign: true });

// An agent as "sara (agent)", a companion by its display name, agentlab's services by name, a Coolify app by its name in
// Coolify; any other service of those stacks as its owner's ("sara's queue"); anything else keeps its container name.
export function whoIs(c: ClusterJson, container: string, seen: Seen = {}): Who {
  const labels = seen.labels ?? {};
  if (labels[CHECK_LABEL]) return foreign(container);
  const stack = seen.stack || labels['coolify.resourceName'] || '';
  const service = (seen.stack ? seen.service : '') || labels[COMPOSE_SERVICE] || ''; // a row outside a stack holds its name
  const owned = (owner: string, main: boolean): Who =>
    plain(main || !service ? owner : `${whose(owner)} ${SERVICE_NAMES[service] ?? service}`);
  if (stack.startsWith(AGENT_STACK)) {
    const id = stack.slice(AGENT_STACK.length);
    return service === 'agent' ? { name: `${id} (agent)`, agent: true } : owned(id, false);
  }
  if (stack.startsWith(COMPANION_STACK)) {
    const name = displayName(c, stack.slice(COMPANION_STACK.length));
    return service === 'companion' ? plain(`${name} (companion)`) : owned(name, false);
  }
  if (stack === 'agentlab-core') return CORE_SERVICES.has(service) ? plain(capitalize(service)) : owned('Core', false);
  if (stack.startsWith(CHANNELS_STACK)) return owned('Channels', service === 'channels');
  const own = OWN_STACKS[stack];
  if (own) return owned(capitalize(own), service === own);
  if (stack === 'coolify') return plain(container === 'coolify' ? 'Coolify' : container);
  const coolify = labels['coolify.type'] === 'service' ? labels['coolify.serviceName'] : labels['coolify.resourceName'];
  if (coolify) return plain(capitalize(coolify));
  if (stack && service) return plain(capitalize(service)); // one of hub.extra_stacks, seen without its labels
  return labels[COMPOSE_SERVICE] ? plain(container) : foreign(container); // no stack, no compose: a throwaway
}

// A container's labels from `docker inspect`'s answer ({} when it failed or was not an object).
export function labelsOf(code: number, out: string): Record<string, string> {
  if (code !== 0) return {};
  try {
    const parsed = JSON.parse(out) as unknown;
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

// Names of containers whose incidents have all closed are dropped.
export function forget(file: AlertsFile): void {
  const open = new Set(Object.keys(file.machines).map((k) => k.slice(k.indexOf(':') + 1)));
  for (const container of Object.keys(file.names)) if (!open.has(container)) delete file.names[container];
}

const AFFECTED = ' Chats in progress may need a nudge.';
export const affected = (who: Who): string => (who.agent ? AFFECTED : '');

// Feeds the readings to their machines; an incident back at ok is forgotten. The notices it wrote.
export function apply(file: AlertsFile, readings: readonly Reading[], at = now()): AlertNotice[] {
  const out: AlertNotice[] = [];
  for (const r of readings) {
    const from = file.machines[r.key] ?? { ...fresh(r.kind), kind: r.kind };
    const { to, notice } = step(from, { type: r.event, at });
    if (to.value === 'ok') delete file.machines[r.key];
    else file.machines[r.key] = { ...to, kind: r.kind };
    if (notice === null || (notice === 'recover' && (!KINDS[r.kind].recoveryNote || r.quiet))) continue;
    const text = notice === 'alert' ? r.alert : r.recovered;
    out.push({
      id: randomUUID(),
      at,
      kind: r.kind,
      key: r.key,
      phase: notice === 'alert' ? 'alert' : 'recovered',
      ...text,
      ...(r.quiet ? { quiet: true } : {}),
    });
  }
  file.notices = [...file.notices, ...out].slice(-NOTICES_KEPT);
  return out;
}

// Keys of a kind whose incident is still open: a sensor reports on each, seen or not.
export function open(file: AlertsFile, kind: AlertKind): string[] {
  return Object.entries(file.machines)
    .filter(([, m]) => m.kind === kind)
    .map(([k]) => k);
}

const MB = 2 ** 20;
const gb = (bytes: number): string => `${gigabytes(bytes, 1)} GB`;
const size = (bytes: number): string => (bytes >= GIB ? gb(bytes) : `${Math.round(bytes / MB)} MB`);

// The files that say whether the server itself stalls (stall-rules.ts).
export interface StallFiles {
  proc: string; // /proc: the processes, vmstat, the pressure files
  hungCount: string; // the kernel's hung-task counter, when it keeps one
  kernelLog?: () => string | null; // else the kernel log's text (dmesg when not given); null when it can't be read
}

export interface MemoryFiles {
  pressure: string;
  meminfo: string;
  cgroup: string; // the cgroup v2 tree, whose memory.pressure says who is stalling
  stall?: StallFiles; // none: the server's stalls are not looked for
}

export const STALL_FILES: StallFiles = {
  proc: '/proc',
  hungCount: '/proc/sys/kernel/hung_task_detect_count',
};

export const MEMORY_FILES: MemoryFiles = {
  pressure: '/proc/pressure/memory',
  meminfo: '/proc/meminfo',
  cgroup: '/sys/fs/cgroup',
  stall: STALL_FILES,
};

export const avg10 = (psi: string, line: 'some' | 'full'): number =>
  Number(new RegExp(`^${line} avg10=([\\d.]+)`, 'm').exec(psi)?.[1] ?? 0);

export interface MemorySample {
  some: number; // PSI avg10, %
  full: number;
  available: number; // bytes
  total: number;
}

// The host's memory from the text of /proc/meminfo (null when it could not be read) and of its pressure file ('' on a
// kernel without PSI: available memory alone decides).
export function memoryOf(info: string | null, psi: string): MemorySample | null {
  if (info === null) return null;
  const kb = (name: string): number => Number(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(info)?.[1] ?? 0) * 1024;
  const total = kb('MemTotal');
  if (!total) return null;
  return { some: avg10(psi, 'some'), full: avg10(psi, 'full'), available: kb('MemAvailable'), total };
}

// A cgroup at its own limit: memory.max nearly reached, or above memory.high.
export interface Limited {
  path: string; // under the tree's root: system.slice/docker-<id>.scope
  current: number;
  limit: number;
}

// A leaf cgroup's memory stall, and the cgroup (itself or a parent) whose own limit holds it back, if any.
export interface Stall {
  path: string;
  some: number;
  full: number;
  cap: Limited | null;
}

export const CGROUP_DEPTH = 6;

// A cgroup's byte count from the text of one of its files: 'max' or missing is no limit.
export function bytesOf(text: string | null): number | null {
  const trimmed = text?.trim();
  return trimmed && /^\d+$/.test(trimmed) ? Number(trimmed) : null;
}

// The cgroup at `path` as limited, by what its files say (null for a file that is missing or says 'max').
export function limitedOf(
  path: string,
  current: number | null,
  max: () => number | null,
  high: () => number | null,
): Limited | null {
  if (current === null) return null;
  const maxBytes = max();
  if (maxBytes !== null && current >= maxBytes * MEMORY_CAPPED_AT) return { path, current, limit: maxBytes };
  const highBytes = high();
  if (highBytes !== null && current > highBytes) return { path, current, limit: highBytes };
  return null;
}

// Whether the stall is mostly cgroups reclaiming against their own limit, which the host-wide PSI counts too.
export function capped(stalls: readonly Stall[]): boolean {
  const sum = (list: readonly Stall[]): number => list.reduce((n, s) => n + s.some, 0);
  const atLimit = sum(stalls.filter((s) => s.cap));
  return atLimit >= MEMORY_STALL_MIN && atLimit >= sum(stalls) * MEMORY_CAPPED_SHARE;
}

export interface Stalling {
  explained: boolean; // by cgroups at their own limit
  top: string[]; // the most stalled cgroups, named, with their share
}

const UNKNOWN: Stalling = { explained: false, top: [] };

export function memoryReading(s: MemorySample, stalling: Stalling = UNKNOWN): Reading {
  const pct = Math.round((s.available / s.total) * 100);
  const stalled = s.some >= MEMORY_SOME_AVG10 || s.full >= MEMORY_FULL_AVG10;
  const bad = pct < MEMORY_AVAILABLE_MIN || (stalled && !stalling.explained);
  const most = stalling.top.length ? ` Most stalled: ${stalling.top.join(', ')}.` : '';
  return {
    key: 'memory',
    kind: 'memory',
    event: bad ? 'bad' : 'good',
    alert: {
      title: 'Memory pressure high',
      body:
        `${pct}% available (${gb(s.available)} of ${gb(s.total)}), stalled ${Math.round(s.some)}% of the last 10 s ` +
        `for two minutes.${most} earlyoom stops the largest runaway if free memory falls to 6%.`,
    },
    recovered: { title: 'Memory back to normal', body: `${pct}% available (${gb(s.available)}).` },
  };
}

// The server stalling under its VM is one incident of the memory kind, apart from the containers' own limits.
export const STALL_KEY = 'memory:server-stall';

export function stallReading(v: StallVerdict): Reading {
  return {
    key: STALL_KEY,
    kind: 'memory',
    event: v.stalled ? 'bad' : 'good',
    alert: { title: STALL_TITLE, body: stallText(v) },
    recovered: {
      title: 'The server is no longer stalling',
      body: 'Frozen processes and the memory squeeze have cleared.',
    },
  };
}

export function cappedReading(key: string, who: Who, cap: Limited | null): Reading {
  const limit = cap ? `${size(cap.limit)} ` : '';
  return {
    key,
    kind: 'memory',
    event: cap ? 'bad' : 'good',
    alert: {
      title: `${who.name} is at its ${limit}memory limit`,
      body: 'It slows down while it frees memory, but nothing else is affected.',
    },
    recovered: { title: `${who.name} is back under its memory limit`, body: '' },
    quiet: true,
  };
}

export const DOCKER_SCOPE = /(?:^|\/)docker-([0-9a-f]{12,})\.scope$/;

export function autohealLog(watch: string): string {
  return join(watch, 'autoheal.jsonl');
}

export interface Restart {
  at: number; // epoch ms
  container: string;
  streak: number;
  ok: boolean;
}

// The restarts in the complete lines of the autoheal script's log text (a line still being written waits for the next
// look), and how many bytes those lines took. The script (agentctl's) writes each line's `at` in epoch seconds.
export function restartsOf(text: string): [Restart[], number] {
  const end = text.lastIndexOf('\n') + 1;
  const out: Restart[] = [];
  for (const line of text.slice(0, end).split('\n')) {
    try {
      const r = JSON.parse(line) as Partial<Restart>;
      if (typeof r.container === 'string' && typeof r.at === 'number') {
        out.push({ at: r.at * SECOND_MS, container: r.container, streak: Number(r.streak) || 0, ok: r.ok !== false });
      }
    } catch {
      continue;
    }
  }
  return [out, Buffer.byteLength(text.slice(0, end))];
}

// A container's health as Docker has it now: up (healthy, or running with no health check), down, or still starting.
export function healthOf(code: number, out: string): 'up' | 'down' | 'starting' | 'gone' {
  if (code !== 0) return 'gone';
  const [status, health] = out.trim().split(/\s+/);
  if (status !== 'running') return status === 'restarting' || status === 'created' ? 'starting' : 'down';
  if (health === 'starting') return 'starting';
  return health === 'unhealthy' ? 'down' : 'up';
}

// What an autoheal incident says: its restart (none: the container is unhealthy again after one) and its recovery.
export function autohealTexts(who: Who, r?: Restart): Pick<Reading, 'alert' | 'recovered'> {
  const failed = `Its health check failed ${r?.streak ? `${r.streak} times in a row` : 'over and over'}`;
  const alert =
    r === undefined
      ? { title: `${who.name} is unhealthy again`, body: 'Its health check is failing again after the restart.' }
      : r.ok
        ? { title: `${who.name} restarted by autoheal`, body: `${failed}, so it was restarted.` }
        : { title: `${who.name} is unhealthy and would not restart`, body: `${failed}, and restarting it failed.` };
  return {
    alert: { title: alert.title, body: alert.body + affected(who) },
    recovered: { title: `${who.name} is healthy again`, body: 'It came back after the restart.' },
  };
}

// The autoheal restarts still worth telling (not older than the backlog), as the readings of their incidents.
export function recentRestarts(restarts: readonly Restart[], at: number): Restart[] {
  return restarts.filter((r) => at - r.at <= ALERT_BACKLOG_MS);
}

const CLEAN_STOP = new Set([0, 137, 143]); // exited on its own, or stopped (SIGKILL/SIGTERM) on purpose

const exitCode = (c: Container): number => Number(/^Exited \((\d+)\)/.exec(c.status ?? '')?.[1] ?? 0);

// Down: restarting over and over, dead, or (one of agentlab's own stacks, which all restart unless stopped) exited
// with an error. A container stopped on purpose, or a one-off that finished, is not down.
export function down(c: Container): boolean {
  if (c.state === 'restarting' || c.state === 'dead') return true;
  if (c.state !== 'exited' || !c.stack.startsWith('agentlab-')) return false;
  return !CLEAN_STOP.has(exitCode(c));
}

const SNAPSHOT_STALE_MS = 5 * MINUTE_MS;

function whatHappened(c: Container): string {
  if (c.state === 'restarting') return 'It has kept crashing and restarting for five minutes.';
  if (c.state === 'exited') return `It stopped with an error (exit ${exitCode(c)}) and has been down for five minutes.`;
  return 'It has not been running for five minutes.';
}

// Containers of the stacks the hub shows, named from their containers.json row (labels are not needed there); a
// container removed while down keeps the name it was given.
export function servicesReadings(
  snapshot: Pick<Containers, 'at' | 'items'> | undefined,
  file: AlertsFile,
  cluster: ClusterJson,
  at = now(),
): Reading[] {
  if (!snapshot || at - snapshot.at > SNAPSHOT_STALE_MS) return []; // the watcher's look is old: say nothing
  const texts = (who: Who, c?: Container): Pick<Reading, 'alert' | 'recovered'> => ({
    alert: {
      title: `${who.name} is down`,
      body: (c ? whatHappened(c) : 'It is not running.') + affected(who),
    },
    recovered: { title: `${who.name} is back`, body: c ? 'It is running again.' : 'It was removed.' },
  });
  const out: Reading[] = [];
  const seen = new Set<string>();
  for (const c of snapshot.items) {
    if (!c.stack) continue; // not a stack the hub knows
    const key = `services:${c.name}`;
    seen.add(key);
    const isDown = down(c);
    if (!isDown && !file.machines[key]) continue;
    file.names[c.name] ??= whoIs(cluster, c.name, { stack: c.stack, service: c.service });
    const who = file.names[c.name] ?? plain(c.name);
    out.push({ key, kind: 'services', event: isDown ? 'bad' : 'good', ...texts(who, c) });
  }
  for (const key of open(file, 'services')) {
    if (seen.has(key)) continue;
    const name = key.slice('services:'.length);
    out.push({ key, kind: 'services', event: 'good', ...texts(file.names[name] ?? plain(name)) }); // removed
  }
  return out;
}

// The Windows watchdog's watchdog.jsonl: {"at": "<UTC ISO>", "kind": "watchdog", "action": "restart", "reason": "WSL did
// not answer 3 probes in a row (about 6 minutes): ..."}; only restarts are firings, a half-written line is skipped.
const MINUTES = /about (\d+) minutes/;

export interface Firing {
  at: number; // epoch ms
  minutes: number | null;
}

export function firings(text: string): Firing[] {
  const out: Firing[] = [];
  for (const line of text.split(/\r?\n/)) {
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof e !== 'object' || e === null) continue;
    const { kind, action, at, reason } = e as Record<string, unknown>;
    if (kind !== 'watchdog' || action !== 'restart' || typeof at !== 'string') continue;
    const when = new Date(at).getTime();
    const m = typeof reason === 'string' ? MINUTES.exec(reason) : null;
    if (Number.isFinite(when)) out.push({ at: when, minutes: m ? Number(m[1]) : null });
  }
  return out;
}

export const TAIL_BYTES = 64 * 1024;

const clock = (at: number): string => new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

// The watchdog's firings in the tail of its log (`text`; null when it has no log).
export function watchdogReadings(text: string | null, file: AlertsFile, at = now()): Reading[] {
  const seen = file.watchdog.seen ?? at - ALERT_BACKLOG_MS;
  const recent = (text === null ? [] : firings(text)).filter((f) => f.at > seen);
  const last = recent.at(-1);
  if (last) file.watchdog.seen = last.at;
  else file.watchdog.seen ??= seen;
  const texts = {
    alert: {
      title: 'The host froze and was restarted',
      body:
        `It stopped answering for about ${last?.minutes ?? '?'} minutes; the watchdog restarted it at ` +
        `${last ? clock(last.at) : '?'}${recent.length > 1 ? ` (${recent.length} times since the last report)` : ''}. ` +
        'Everything is back up.',
    },
    recovered: { title: 'The host is back', body: '' },
  };
  if (last) return [{ key: 'watchdog', kind: 'watchdog', event: 'fire', ...texts }];
  return file.machines['watchdog'] ? [{ key: 'watchdog', kind: 'watchdog', event: 'good', ...texts }] : [];
}

export const HOST_AGENT = 'host agent'; // the host agent among the agents told (an agent's id has no space)
const FREE = 'Free space (sudo agentctl storage clean) or raise [storage] budget.';
const CLEAN_NOW =
  "You have the owner's permission to start deleting right away, without asking. First: your own scratch, build caches, finished worktrees, test temp folders, and Docker build cache and unused images you made. " +
  "Never delete anything with unsaved work that is not pushed or saved elsewhere, other people's data, live databases, secrets, or the agents pool.";

type Said = Pick<Reading, 'alert' | 'recovered' | 'tell'>;

// 'bad' from `level` %, and while its incident is open, until REARM_BELOW points under it.
function past(file: AlertsFile, key: string, pct: number, level: number): AlertEvent['type'] {
  if (pct >= level) return 'bad';
  return file.machines[key] && pct >= level - REARM_BELOW ? 'bad' : 'good';
}

// A subject's two incidents: one from WARN_AT %, one from BLOCK_AT % whose clearing is quiet (the first says it).
function levels(file: AlertsFile, key: string, pct: number, warn: Said, block: Omit<Said, 'recovered'>): Reading[] {
  const blockKey = `${key}:block`;
  const blocked = past(file, blockKey, pct, disk.BLOCK_AT);
  return [
    { key, kind: 'storage', event: past(file, key, pct, disk.WARN_AT), ...warn },
    {
      key: blockKey,
      kind: 'storage',
      event: blocked,
      ...block,
      recovered: warn.recovered,
      ...(blocked === 'good' ? { quiet: true } : {}),
    },
  ];
}

// A subject that crosses both levels in one look gets the BLOCK_AT alert alone.
export function oneCrossing(file: AlertsFile, notices: AlertNotice[]): AlertNotice[] {
  const alerted = new Set(notices.filter((n) => n.phase === 'alert').map((n) => n.key));
  const drop = new Set(notices.filter((n) => n.phase === 'alert' && alerted.has(`${n.key}:block`)).map((n) => n.id));
  file.notices = file.notices.filter((n) => !drop.has(n.id));
  return notices.filter((n) => !drop.has(n.id));
}

// The WSL disk filling (the pool's image, Docker's store and the OS share it): the same two levels as the budget.
export function wslReadings(d: disk.Disk, file: AlertsFile, agents: string[]): Reading[] {
  const pct = Math.round(d.pct);
  const left = `The WSL disk has ${disk.gb(d.free)} free of ${disk.gb(d.size)}.`;
  const why = 'Docker images and logs outside the pool fill it too.';
  return levels(
    file,
    'storage:wsl',
    d.pct,
    {
      alert: {
        title: `WSL disk ${pct}% full`,
        body: `${left} ${why} At ${disk.BLOCK_AT}% (or under ${disk.gb(disk.BLOCK_FREE)} free) new builds and heavy jobs are blocked. ${FREE}`,
      },
      recovered: { title: `WSL disk back to ${pct}%`, body: left },
      tell: {
        agents,
        title: `Disk ${pct}% full: free space`,
        text:
          `Notice from agentlab: the machine's disk is ${pct}% full. ${CLEAN_NOW} Past ${disk.BLOCK_AT}% new builds, ` +
          'installs and test runs are refused until space is freed.',
      },
    },
    {
      alert: {
        title: `WSL disk ${pct}% full: new builds blocked`,
        body: `${left} New builds and heavy jobs are blocked until space is freed. ${why} ${FREE}`,
      },
      tell: {
        agents,
        title: `Disk ${pct}% full: free space`,
        text:
          `Notice from agentlab: the machine's disk is ${pct}% full, so new builds, installs and test runs are ` +
          `refused until space is freed. ${CLEAN_NOW}`,
      },
    },
  );
}

export function budgetReadings(b: disk.Budget, file: AlertsFile, agents: string[]): Reading[] {
  const pct = Math.round(b.pct);
  const used = `agentlab uses ${disk.gb(b.used)} of its ${disk.gb(b.budget)} disk budget (${b.pct}%).`;
  const largest = `Largest: ${disk.largest(b)}.`;
  return levels(
    file,
    'storage:budget',
    b.pct,
    {
      alert: {
        title: `Disk budget ${pct}% used`,
        body: `${used} ${largest} At ${disk.BLOCK_AT}% new builds and heavy jobs are blocked. ${FREE}`,
      },
      recovered: { title: `Disk budget back to ${pct}%`, body: used },
      tell: {
        agents,
        title: `Disk budget ${pct}% used: free space`,
        text:
          `Notice from agentlab: the machine's disk budget is ${b.pct}% used. ${CLEAN_NOW} At ${disk.BLOCK_AT}% ` +
          'new builds, installs and test runs are refused until space is freed.',
      },
    },
    {
      alert: {
        title: `Disk budget ${pct}% used: new builds blocked`,
        body: `${used} New builds and heavy jobs are blocked until space is freed. ${largest} ${FREE}`,
      },
      tell: {
        agents,
        title: `Disk budget ${pct}% used: free space`,
        text:
          `Notice from agentlab: the machine's disk budget is ${b.pct}% used, so new builds, installs and test runs ` +
          `are refused until space is freed. ${CLEAN_NOW}`,
      },
    },
  );
}

// The deepest big folders of these agents in the last breakdown, largest first: "sara home/.cache 12 GB".
export function fills(scan: Usage['scan'], agents: readonly string[], n = 3): string {
  const rows = (scan?.items ?? []).filter((r) => agents.includes(r.agent));
  const inside = (r: (typeof rows)[number]): boolean =>
    rows.some((o) => o !== r && o.agent === r.agent && (r.path === '' || o.path.startsWith(`${r.path}/`)));
  return rows
    .filter((r) => !inside(r))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, n)
    .map((r) => `${r.agent} ${r.path || 'folder'} ${disk.gb(r.bytes)}`)
    .join(', ');
}

// An agent's share (the agents' part of the budget on a shared pool, its owner's own disk otherwise).
export function shareReadings(s: Share, scan: Usage['scan'], file: AlertsFile): Reading[] {
  const pct = Math.round((100 * s.used) / s.size);
  const left = disk.gb(Math.max(0, s.size - s.used));
  const most = fills(scan, s.agents);
  const what = `${most ? ` Most of it: ${most}.` : ''} Agents on it: ${s.agents.join(', ')}.`;
  return levels(
    file,
    `storage:${s.key}`,
    (100 * s.used) / s.size,
    {
      alert: { title: `${s.label} is ${pct}% full`, body: `${left} left.${what}` },
      recovered: { title: `${s.label} back to ${pct}%`, body: `${left} free.` },
      tell: {
        agents: s.agents,
        title: `${s.label} is ${pct}% full: free space`,
        text: `Notice from agentlab: this agent's storage is ${pct}% full (${left} left). ${CLEAN_NOW}`,
      },
    },
    {
      alert: {
        title: `${s.label} is ${pct}% full: new builds blocked`,
        body: `Only ${left} left. New builds and heavy jobs of its agents are blocked until space is freed.${what}`,
      },
      tell: {
        agents: s.agents,
        title: `${s.label} is ${pct}% full: free space`,
        text:
          `Notice from agentlab: this agent's storage is ${pct}% full (${left} left), so new builds, installs and ` +
          `test runs are refused until space is freed. ${CLEAN_NOW}`,
      },
    },
  );
}

// The disk budget (every agent's, the host agent's too) and each agent's share, from usage.json while it is fresh.
export function storageReadings(
  usage: Partial<Usage> | undefined,
  file: AlertsFile,
  cluster: ClusterJson,
  hostAgent: boolean,
  at = now(),
): Reading[] {
  const out: Reading[] = [];
  const b = usage?.budget;
  if (b && at - b.at <= disk.STALE_MS) {
    const everyone = cluster.agents.filter((a) => a.id && a.path).map((a) => a.id);
    const told = hostAgent ? [...everyone, HOST_AGENT] : everyone;
    out.push(...budgetReadings(b, file, told));
    if (b.wsl) out.push(...wslReadings(b.wsl, file, told));
  }
  const shares = sharesOf(usage, cluster, at);
  if (!shares.length) return out; // nothing fresh to say about them: open incidents wait
  const seen = new Set<string>();
  for (const s of shares) {
    seen.add(`storage:${s.key}`).add(`storage:${s.key}:block`);
    out.push(...shareReadings(s, usage?.scan, file));
  }
  const gone = { title: '', body: '' };
  for (const key of open(file, 'storage')) {
    if (seen.has(key) || key.startsWith('storage:budget') || key.startsWith('storage:wsl')) continue;
    out.push({ key, kind: 'storage', event: 'good', alert: gone, recovered: gone, quiet: true }); // its disk is gone
  }
  return out;
}
