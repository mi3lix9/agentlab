// What the throttle admits against: memory and pressure as the kernel words them (facts.service.ts reads the files).
import type { MemoryUse } from './scheduler.ts';

const MiB = 2 ** 20;

// [used, hard limit] in MB from a cgroup's memory.stat, memory.current and memory.max; page cache doesn't count as used.
export function usageOf(stat: string, current: string, max: string): MemoryUse {
  const rows = new Map(
    stat
      .split('\n')
      .filter(Boolean)
      .map((l) => l.split(/\s+/) as [string, string]),
  );
  const used = Number(current) - Number(rows.get('file') ?? 0);
  return [Math.floor(used / MiB), Math.floor(Number(max) / MiB)];
}

// PSI "some" avg10, %, from /proc/pressure/<kind>.
export function pressureOf(text: string): number {
  const some = text.split('\n')[0] ?? '';
  return Number(some.split('avg10=')[1]?.split(/\s+/)[0] ?? 0);
}

// The docker.scope cgroup folder a container of the pool runs in.
export const scopeOf = (pool: string, containerId: string): string => `${pool}/docker-${containerId}.scope`;
