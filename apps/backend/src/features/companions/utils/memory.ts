// The companion says so when its memory jumps, and what the pass was doing: the kernel's kill of a process that ran out of
// memory leaves no word of what grew.
import { heapStats } from 'bun:jsc';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { log } from '@/core/companion-config.ts';
import { stepNow } from './pass.ts';

export const JUMP_BYTES = 80 * 2 ** 20; // growth between two looks that is told
const TELL_EVERY_MS = 30 * SECOND_MS; // at most one line this often

const mb = (bytes: number): string => `${Math.round(bytes / 2 ** 20)} MB`;

let before = 0;
let toldAt = 0;

// The line to log for a look at `rss` bytes (null: nothing to tell), given the look before. `stats` is read only when told.
export function jumpLine(
  from: number,
  rss: number,
  step: string,
  stats: () => { heapSize: number; extraMemorySize: number; objectTypeCounts: Record<string, number> },
): string | null {
  if (!from || rss - from < JUMP_BYTES) return null;
  const s = stats();
  const top = Object.entries(s.objectTypeCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([type, n]) => `${type} ${n}`)
    .join(', ');
  return `memory jumped from ${mb(from)} to ${mb(rss)}; heap ${mb(s.heapSize)}, outside it ${mb(s.extraMemorySize)}; doing: ${step || 'nothing in the pass'}; most objects: ${top}`;
}

// One look at the process's memory, on the heartbeat.
export function look(at = Date.now()): void {
  const rss = process.memoryUsage.rss();
  const line = jumpLine(before, rss, stepNow(), heapStats);
  before = rss;
  if (line && at - toldAt >= TELL_EVERY_MS) {
    toldAt = at;
    log.warn(line);
  }
}
