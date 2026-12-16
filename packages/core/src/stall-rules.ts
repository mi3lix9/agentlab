// A server that stalls under its VM: the provider's memory balloon takes pages back (balloon_inflate rising, deflate
// flat) and processes freeze in uninterruptible I/O, waiting on the hypervisor. None of it is agentlab's doing and
// nothing agentlab can do clears it, so the host watcher says so, with the numbers. These are the rules and the
// parsing of what the kernel prints; the files are read in the watcher (apps/backend/src/features/alerts).
const MINUTE_MS = 60_000;

export const FROZEN_AFTER_MS = 3 * MINUTE_MS; // a process in D this long is frozen, not waiting on a disk
export const HUNG_MEMORY_MS = 10 * MINUTE_MS; // a hung-task warning counts this long
export const BALLOON_PAGES_PER_MIN = 50_000; // balloon_inflate rising faster than this (200 MB a minute) is a squeeze
export const PAGE_BYTES = 4096;
export const STALL_FRESH_MS = 10 * MINUTE_MS; // a verdict older than this says nothing now

export interface Balloon {
  inflate: number; // /proc/vmstat balloon_inflate (pages)
  deflate: number;
}

// A process in uninterruptible sleep (D) that belongs to agentlab: an agent's, the watcher's, a companion's.
export interface DProc {
  key: string; // pid and start time: one process
  pid: number;
  comm: string;
  wchan: string; // the kernel function it sleeps in
  cgroup: string;
}

export interface StallSample {
  at: number; // epoch ms
  memoryFull: number; // PSI avg10, %
  ioFull: number;
  hungTasks: number | null; // the kernel's count of hung-task warnings; null when it keeps none
  dstate: DProc[];
  balloon: Balloon | null; // null on a machine with no balloon
}

export interface StallVerdict {
  at: number;
  stalled: boolean;
  numbers: string[]; // what was seen, for the notice and the status line
}

export const STALL_TITLE = 'The server is stalling';
export const STALL_ADVICE =
  'The host is reclaiming memory from this VM, or processes are frozen waiting on the hypervisor. It is not ' +
  'agentlab: contact the provider. A reboot clears frozen processes.';

// balloon_inflate and balloon_deflate in the text of /proc/vmstat; null when it has no balloon.
export function balloonOf(vmstat: string): Balloon | null {
  const count = (name: string): number | null => {
    const m = new RegExp(`^${name} (\\d+)$`, 'm').exec(vmstat);
    return m ? Number(m[1]) : null;
  };
  const inflate = count('balloon_inflate');
  const deflate = count('balloon_deflate');
  return inflate === null || deflate === null ? null : { inflate, deflate };
}

// The count in /proc/sys/kernel/hung_task_detect_count; null when the file is not there.
export function hungCountOf(text: string | null): number | null {
  const n = text === null ? Number.NaN : Number(text.trim());
  return Number.isInteger(n) ? n : null;
}

// The kernel log's "blocked for more than N seconds" lines: the count, on kernels that keep no counter.
export function hungInLog(log: string | null): number | null {
  return log === null ? null : log.split('\n').filter((l) => /blocked for more than \d+ seconds/.test(l)).length;
}

// The state letter and command of /proc/<pid>/stat ("1234 (my prog) D 1 ..."), and its start time (field 22).
export function statOf(stat: string): { comm: string; state: string; start: string } | null {
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const rest = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  return { comm: stat.slice(open + 1, close), state: rest[0] ?? '', start: rest[19] ?? '' };
}

// Whether a cgroup path is agentlab's: its pool, its units, a container's scope under them.
export const isAgentlab = (cgroup: string): boolean => cgroup.includes('agentlab');

const perMinute = (from: number, to: number, ms: number): number => ((to - from) / ms) * MINUTE_MS;
const mb = (pages: number): number => Math.round((pages * PAGE_BYTES) / 2 ** 20);

// Looks at one sample after another: what it keeps is when each process was first seen in D, the last balloon reading
// and when the kernel last warned of a hung task.
export class StallWatch {
  private prev: StallSample | null = null;
  private readonly firstSeen = new Map<string, number>();
  private hungAt = 0;

  look(s: StallSample): StallVerdict {
    const numbers: string[] = [];
    const prev = this.prev;
    this.prev = s;

    const now = new Set(s.dstate.map((p) => p.key));
    for (const key of this.firstSeen.keys()) if (!now.has(key)) this.firstSeen.delete(key);
    for (const key of now) if (!this.firstSeen.has(key)) this.firstSeen.set(key, s.at);
    const frozen = s.dstate.filter((p) => s.at - (this.firstSeen.get(p.key) ?? s.at) >= FROZEN_AFTER_MS);
    if (frozen.length) {
      const oldest = Math.max(...frozen.map((p) => s.at - (this.firstSeen.get(p.key) ?? s.at)));
      const who = [...new Set(frozen.map((p) => `${p.comm} in ${p.wchan || 'the kernel'}`))].slice(0, 3).join(', ');
      numbers.push(
        `${frozen.length} agentlab ${frozen.length === 1 ? 'process' : 'processes'} frozen in uninterruptible I/O ` +
          `for up to ${Math.round(oldest / MINUTE_MS)} min (${who})`,
      );
    }

    const was = prev?.hungTasks ?? null;
    if (was !== null && s.hungTasks !== null && s.hungTasks > was) this.hungAt = s.at;
    if (this.hungAt && s.at - this.hungAt < HUNG_MEMORY_MS)
      numbers.push(`the kernel reported hung tasks (${s.hungTasks ?? '?'} in total)`);

    let ballooning = false;
    if (prev?.balloon && s.balloon && s.at > prev.at) {
      const ms = s.at - prev.at;
      const up = perMinute(prev.balloon.inflate, s.balloon.inflate, ms);
      const down = perMinute(prev.balloon.deflate, s.balloon.deflate, ms);
      ballooning = up >= BALLOON_PAGES_PER_MIN && down < up / 10;
      if (ballooning)
        numbers.push(
          `the hypervisor balloon is taking ${mb(up)} MB a minute (${Math.round(up / 1000)}k pages inflated, ` +
            `${Math.round(down / 1000)}k given back)`,
        );
    }

    const stalled = frozen.length > 0 || ballooning || (this.hungAt > 0 && s.at - this.hungAt < HUNG_MEMORY_MS);
    if (stalled)
      numbers.push(`memory stalled ${Math.round(s.memoryFull)}%, I/O ${Math.round(s.ioFull)}% of the last 10 s`);
    return { at: s.at, stalled, numbers };
  }
}

export const stallText = (v: StallVerdict): string => `${STALL_ADVICE} ${v.numbers.join('; ')}.`;

// What watch/stall.json holds: the last verdict, for `agentctl status` and doctor.
export interface StallFile {
  at: number;
  stalled: boolean;
  numbers: string[];
}

// The status line for the file, when it says the server is stalling now.
export function stallLine(file: Partial<StallFile> | null, now: number): string {
  if (!file?.stalled || typeof file.at !== 'number' || now - file.at > STALL_FRESH_MS) return '';
  return `${STALL_TITLE}: ${stallText({ at: file.at, stalled: true, numbers: file.numbers ?? [] })}`;
}

// Where the watcher keeps its last verdict, in the watch folder under the data folder.
export const stallFile = (cfg: { data: string }): string => `${cfg.data}/hub/watch/stall.json`;
