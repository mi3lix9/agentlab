// Disk usage, fill alerts, the disk budget and the per-folder breakdown for the hub's Storage screen (usage.json). The
// reads of the disks themselves are disks.service.ts and stored.service.ts, and the round's check is applier.service.ts.
import { basename, relative } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { gigabytes } from '@agentlab/core/size-rules';
import type { Usage, Use } from '@agentlab/core/host';
import { BLOCK_AT, Budget, type Disk, gb, type Level, levelOf, refusal, STALE_MS, worst } from '@agentlab/core/storage';
import { freshStored, measure, placesOf } from '@agentlab/platform/storage/measure';
import type { Host } from '@/core/host-context.ts';
import {
  ALERT_LEVELS,
  CLUSTER_PATH,
  JANITOR_AT,
  MAIN,
  REARM_BELOW,
  SCAN_EVERY_MS,
  SCAN_HOLD_MS,
  SCAN_MIN_BYTES,
} from '@/core/utils/host-settings.ts';
import { now } from '@/core/utils/clock.ts';
import type { WatchStore } from '@/core/watch-folder.ts';
import { usageFromFile, usageToFile } from './usage-file.ts';

export const SCAN_UNIT = 'agentlab-watch-scan';
export const BUDGET_UNIT = 'agentlab-watch-budget';
export const MOUNTS = '/proc/self/mounts';
export type Row = NonNullable<Usage['scan']>['items'][number];

export interface StorageState {
  alerted?: Record<string, number>; // storage key -> level last alerted
  unmounted?: string[];
  wsl?: Level; // the WSL disk's level last seen
  scanTried?: number; // epoch ms the check last started the breakdown, whether or not it finished
}

// The mount points in the text of /proc/self/mounts, in order (the last mount at a path is the one in use).
export function parseMounts(text: string): string[][] {
  return text
    .split('\n')
    .map((l) => l.split(/\s+/))
    .filter((f) => f.length > 1);
}

export function crossed(pct: number): number {
  return Math.max(0, ...ALERT_LEVELS.filter((level) => pct >= level));
}

// ['up' | 'down', level] or undefined; `alerted` is the level last alerted (0 = none).
export function alertChange(pct: number, alerted: number): ['up' | 'down', number] | undefined {
  const level = crossed(pct);
  if (level > alerted) return ['up', level];
  if (alerted && pct < alerted - REARM_BELOW) return ['down', level];
  return undefined;
}

export async function alert(host: Host, state: StorageState, key: string, label: string, use: Use): Promise<void> {
  const pct = use.size ? (100 * use.used) / use.size : 0;
  state.alerted ??= {};
  const alerted = state.alerted;
  const change = alertChange(pct, alerted[key] ?? 0);
  if (change?.[0] === 'up') {
    host.events.record(
      'alert',
      `💾 ${label} ${pct.toFixed(0)}% full`,
      `${gigabytes(use.avail, 0, 'decimal')} GB left`,
      false,
    );
    if (change[1] >= JANITOR_AT) {
      await host.enqueue.janitor(`${label} at ${pct.toFixed(0)}%`);
      host.events.record('cleanup', `Cleanup started: ${label} at ${pct.toFixed(0)}%`);
    }
  } else if (change) {
    host.events.record('alert', `${label} back to ${pct.toFixed(0)}%`);
  }
  if (change) alerted[key] = change[1];
}

// The WSL disk rising to its warn or block level: the cleanup, with the Docker GC (agentlab's unused images, the build
// cache past its share), runs now, once per rise.
export async function wslCleanup(host: Host, state: StorageState, d: Disk): Promise<void> {
  const was = state.wsl ?? 'ok';
  state.wsl = d.level;
  if (d.level === 'ok' || d.level === was || worst(d.level, was) !== d.level) return;
  await host.enqueue.janitor(`WSL disk at ${Math.round(d.pct)}%`);
  host.events.record('cleanup', `Cleanup started: WSL disk at ${Math.round(d.pct)}% (${gb(d.free)} free)`);
}

// Whether a cleanup finished after `at` (the janitor's closing event), so the breakdown is out of date.
export function cleanedSince(host: Host, at: number): boolean {
  for (const e of host.events.list(undefined, 200)) {
    if (e.at <= at) return false;
    if (e.kind === 'cleanup' && (e.title.startsWith('Cleanup freed') || e.title.startsWith('Cleanup: '))) return true;
  }
  return false;
}

// Whether the breakdown is walked again now. The walk keeps a processor busy for minutes, so on a server with more work
// than processors it waits for a quiet moment, up to SCAN_HOLD_MS.
export function scanDue(scan: { age: number; cleaned: boolean }, server: { load: number; cores: number }): boolean {
  if (scan.age > SCAN_HOLD_MS) return true;
  return server.load <= server.cores && (scan.age > SCAN_EVERY_MS || scan.cleaned);
}

export function startScan(host: Host): Promise<void> {
  return inUnit(host, SCAN_UNIT, 'scan', SCAN_MAX_S, SCAN_MEMORY);
}

export function startBudget(host: Host): Promise<void> {
  return inUnit(host, BUDGET_UNIT, 'budget', BUDGET_MAX_S, BUDGET_MEMORY);
}

export const SCAN_MAX_S = 2 * 3600; // a breakdown walks every agent's files
export const BUDGET_MAX_S = 15 * 60;
// A unit has no swap, so past MemoryHigh the kernel only slows it. The breakdown holds every extent it counted: it
// reached 600 MB while held at 512M, and crawled there until its time ran out.
const SCAN_MEMORY = { high: '1536M', max: '2G' };
const BUDGET_MEMORY = { high: '512M', max: '1G' };
export const STOP_MAX_S = 30; // after its time, or a stop, a unit is killed this long after it was asked to end

const frozenSaid = new Set<string>();

// A unit that was asked to stop and still has not: a process of it is frozen in uninterruptible I/O (a stalling server),
// which not even a kill ends, and its name stays taken until it does. Said once, so the watcher's log is not filled.
function frozen(host: Host, unit: string): void {
  if (frozenSaid.has(unit)) return;
  frozenSaid.add(unit);
  host.events.record(
    'scan',
    `${unit} is stuck`,
    'A process of it is frozen in uninterruptible I/O and cannot be killed; the next run waits until it ends. ' +
      'The server is likely stalling (see the alerts); a reboot clears it.',
    false,
  );
}

// `main.ts <command>` in a transient unit of its own at idle priority, unless one runs already. It ends after `maxS`
// (and is killed STOP_MAX_S later), so a frozen run is cut off and the next one is not held up behind it.
async function inUnit(
  host: Host,
  unit: string,
  command: string,
  maxS: number,
  memory: { high: string; max: string },
): Promise<void> {
  const state = (await host.run(['systemctl', 'is-active', unit])).out;
  if (state === 'active') return;
  if (state === 'deactivating') {
    frozen(host, unit);
    return;
  }
  frozenSaid.delete(unit);
  await host.run(['systemctl', 'reset-failed', unit]);
  await host.run([
    'systemd-run',
    '--unit',
    unit,
    '--collect',
    `--setenv=AGENTLAB_CLUSTER=${CLUSTER_PATH}`,
    ...[
      'Slice=agentlab.slice',
      'IOSchedulingClass=idle',
      'Nice=15',
      `MemoryHigh=${memory.high}`,
      `MemoryMax=${memory.max}`,
      'MemorySwapMax=0',
      `RuntimeMaxSec=${maxS}`,
      `TimeoutStopSec=${STOP_MAX_S}`,
    ].flatMap((p) => ['-p', p]),
    process.execPath,
    MAIN,
    command,
  ]);
}

// The host agent's folder on the host, '' when it is off.
export function hostAgentFolder(host: Host): string {
  return host.cluster().host_agent?.folder ?? '';
}

// usage.json as it was last written (times in epoch ms): this feature owns the file, and everyone else reads it through
// these.
export function usageOf(store: WatchStore): Partial<Usage> | undefined {
  return usageFromFile(store.load('usage.json'));
}

export function saveUsage(store: WatchStore, usage: Partial<Usage>): void {
  store.dump('usage.json', usageToFile(usage));
}

// The disk budget as last measured, however old; undefined before the first measure.
export function measuredBudget(store: WatchStore): Budget | undefined {
  const got = Budget.safeParse(usageOf(store)?.budget);
  return got.success ? got.data : undefined;
}

// The storage page's last breakdown of the agents' folders: [agent, path below its folder, bytes].
export function scannedRows(store: WatchStore): [string, string, number][] {
  const items = usageOf(store)?.scan?.items;
  const rows = Array.isArray(items) ? (items as { agent?: unknown; path?: unknown; bytes?: unknown }[]) : [];
  return rows.flatMap((r): [string, string, number][] =>
    typeof r.agent === 'string' && typeof r.path === 'string' && typeof r.bytes === 'number'
      ? [[r.agent, r.path, r.bytes]]
      : [],
  );
}

// The disk budget measured now into usage.json (in its own unit: du and docker take seconds).
export function measureBudget(host: Host): void {
  const at = now();
  const scan = usageOf(host.store)?.scan;
  const rows = scan?.stored ? scan.items.filter((i) => i.path === '') : [];
  const stored = freshStored(new Map(rows.map((i) => [i.agent, i.bytes])), scan?.at ?? 0, at);
  const budget = measure(placesOf(host.cluster()), undefined, at, stored);
  saveUsage(host.store, { ...usageOf(host.store), budget });
}

// The disk budget as last measured, while it is fresh; undefined otherwise (a hot path never measures).
export function lastBudget(store: WatchStore, at = now()): Budget | undefined {
  const got = measuredBudget(store);
  return got && at - got.at <= STALE_MS ? got : undefined;
}

// Why `what` may not start now: the budget, as last measured, is at its block level; null when it may.
export function budgetRefusal(store: WatchStore, what: string, at = now()): string | null {
  const b = lastBudget(store, at);
  return b ? refusal(b, what) : null;
}

// The part of the disk agents live on: the budget's agents' part on a shared pool, each person's own disk otherwise.
export interface Share {
  key: string; // 'pool', or the person's disk (its mount point)
  label: string;
  agents: string[];
  used: number; // bytes
  size: number;
}

type Placed = Pick<ClusterJson, 'agents' | 'storage'>;

export function sharesOf(usage: Partial<Usage> | undefined, cluster: Placed, at = now()): Share[] {
  const agents = cluster.agents.filter((a) => a.id && a.path);
  if (cluster.storage.mode !== 'per-person') {
    const b = usage?.budget;
    const pool = b && at - b.at <= STALE_MS ? b.parts.find((p) => p.key === 'pool') : undefined;
    if (!pool?.cap || !agents.length) return [];
    return [
      { key: 'pool', label: "The agents' storage", agents: agents.map((a) => a.id), used: pool.bytes, size: pool.cap },
    ];
  }
  if (!usage?.units || at - (usage.at ?? 0) > STALE_MS) return [];
  const out: Share[] = [];
  for (const [unit, use] of Object.entries(usage.units)) {
    const on = agents.filter((a) => a.storage_unit === unit).map((a) => a.id);
    if (use?.size && on.length) {
      out.push({ key: unit, label: `The ${basename(unit)} disk`, agents: on, used: use.used, size: use.size });
    }
  }
  return out;
}

// Why each agent's heavy jobs may not start now, by agent: the budget or its share at the block level.
export function heavyRefusals(store: WatchStore, cluster: Placed, what: string, at = now()): Map<string, string> {
  const whole = budgetRefusal(store, what, at);
  if (whole) return new Map(cluster.agents.map((a) => [a.id, whole]));
  const out = new Map<string, string>();
  for (const s of sharesOf(usageOf(store), cluster, at)) {
    if (levelOf(s.used, s.size) !== 'block') continue;
    const why =
      `${what} refused: ${s.label.toLowerCase()} is ${Math.round((100 * s.used) / s.size)}% full (${gb(s.used)} of ` +
      `${gb(s.size)}, the limit for new work is ${BLOCK_AT}%). Free space (sudo agentctl storage clean) or raise ` +
      '[storage] budget.';
    for (const a of s.agents) out.set(a, why);
  }
  return out;
}

// Breakdown rows from `du -x -B1 --max-depth=N <base>` (space on disk); the agent's total has path ''.
export function breakdown(duOutput: string, agent: string, base: string): Row[] {
  const rows: Row[] = [];
  for (const line of duOutput.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const size = line.slice(0, tab);
    const folder = line.slice(tab + 1);
    if (!folder || !/^\d+$/.test(size)) continue;
    const rel = relative(base, folder) || '.';
    if (Number(size) >= SCAN_MIN_BYTES || rel === '.') {
      rows.push({ agent, path: rel === '.' ? '' : rel, bytes: Number(size) });
    }
  }
  return rows;
}
