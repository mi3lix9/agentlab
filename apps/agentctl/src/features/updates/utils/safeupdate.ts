// Safe updates: the heavy work an update waits for, where a rollback goes, and what the checks after a deploy read. This
// file holds what needs no machine; the machine is machine.ts, and what runs and reads is safeupdate.service.ts.
import { dirname } from 'node:path';
import type { Doc } from '@/core/utils/yaml.ts';
import { DOCKET_STACK } from '@/features/stacks/index.ts';
import { install } from '@/features/setup/index.ts';

export const POOL = '/sys/fs/cgroup/agentlab.slice';
export const PRESSURE_SOME = 20; // % of the last 10 s some task waited for memory
export const AVAILABLE_MIN = 10; // % of memory available
export const HEAVY_WAIT_S = 2 * 3600; // a scheduled update waits this long for heavy work, then tries the next run
export const HEAVY_EVERY_S = 300;
// agentlab's transient units: host jobs (agentctl runs, the deps upgrade), disk conversions, and systemd-run's own
// names (the dependency checks' sandboxes)
export const HEAVY_UNIT = /^(agentlab-job-|agentlab-convert-|run-u?\d*)/;
// The storage scan is read-only and the watcher starts it again when its breakdown is stale: it never holds an update.
export const SCAN_UNIT = 'agentlab-watch-scan';

// The unit this process runs in (an update started by the host queue runs in its own job unit), '' when none.
export function ownUnit(cgroup: string): string {
  const path =
    cgroup
      .split('\n')
      .find((l) => l.startsWith('0::'))
      ?.slice(3) ?? '';
  return path.split('/').findLast((p) => p.endsWith('.service') || p.endsWith('.scope')) ?? '';
}

export function memoryShort(pressure: string, meminfo: string): string {
  const some = Number(/^some avg10=([\d.]+)/m.exec(pressure)?.[1] ?? 0);
  const total = Number(/^MemTotal:\s+(\d+)/m.exec(meminfo)?.[1] ?? 0);
  const available = Number(/^MemAvailable:\s+(\d+)/m.exec(meminfo)?.[1] ?? total);
  const pct = total ? Math.round((available / total) * 100) : 100;
  if (some >= PRESSURE_SOME) return `memory pressure ${some}% (over ${PRESSURE_SOME}%)`;
  if (pct < AVAILABLE_MIN) return `only ${pct}% of memory available (under ${AVAILABLE_MIN}%)`;
  return '';
}

// What heavy work runs, one phrase each, from the units of the pool, the unit this process is in and what memory says.
export function heavyPhrases(units: string[], self: string, memory: string): string[] {
  const out: string[] = [];
  const jobs = units.filter((u) => u !== self && HEAVY_UNIT.test(u));
  if (jobs.length) out.push(`agentlab jobs ${jobs.join(', ')}`);
  if (memory) out.push(memory);
  return out;
}

export const isUnit = (name: string): boolean => name.endsWith('.service') || name.endsWith('.scope');

// The folder the launcher builds releases in.
export const defaultReleases = (): string => process.env['AGENTLAB_RELEASES'] ?? dirname(install.RELEASE);
export const GOOD = 'good'; // a link to the release that last came up healthy
export const HELD = 'held'; // the release name an update rolled back: the launcher runs current instead of rebuilding it

// Where a rollback goes: the last good release, else the one this update started from (when it is built); null when
// neither is there or it is the release that failed.
export function rollbackFrom(
  bad: string,
  good: string | null,
  from: string | undefined,
  fromBuilt: boolean,
): string | null {
  const target = good ?? (from && fromBuilt ? from : null);
  return target && target !== bad ? target : null;
}

export const SETTLE_S = 10; // a host unit restarts itself after 5 s (RestartSec): a crash on start shows within this
export const UNITS = ['agentlab-watch.service', 'agentlab-throttle.service', 'agentlab-queue.service'];

// When a unit last started, from `systemctl show -P ActiveEnterTimestamp --timestamp=unix`: undefined when it can't be told.
export function unitStart(rc: number, at: string): number | undefined {
  const s = Number(at.trim().replace(/^@/, ''));
  return rc === 0 && s > 0 ? s : undefined;
}

// When each container last started, in seconds, from `docker inspect -f {{.State.StartedAt}}`.
export function containerStarts(rc: number, at: string): number[] {
  const out: number[] = [];
  for (const line of rc === 0 ? at.split('\n') : []) {
    const ms = Date.parse(line.trim());
    if (ms > 0) out.push(ms / 1000);
  }
  return out;
}

// The stacks whose services must be up after a deploy: [stack, its services].
export function coreStacks(core: Doc, docket: Doc): [string, string[]][] {
  return [
    ['agentlab-core', Object.keys(core['services'] ?? {})],
    [DOCKET_STACK, Object.keys(docket['services'] ?? {})],
  ];
}

// How long a deploy waits before it looks at the units: the rest of SETTLE_S after the newest start (none: the whole wait).
export function settleWait(starts: number[], now: number, again: number): number {
  const newest = starts.length ? Math.max(...starts) : now;
  return Math.min(SETTLE_S, newest + SETTLE_S - again);
}

// What is not up in a stack, from its services' states: `stack/service state (detail)`.
export function downIn(stack: string, seen: [string, string, string][]): string[] {
  return seen
    .filter(([, st]) => !['running', 'healthy', 'starting'].includes(st))
    .map(([s, st, detail]) => `${stack}/${s} ${st}${detail ? ` (${detail})` : ''}`);
}
