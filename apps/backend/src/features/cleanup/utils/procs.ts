// What the cleanup knows about orphaned and zombie processes inside an agent's container (procs.service.ts reads them
// from the host's /proc). An orphan is a process re-parented to the container's init that is not one of supervisord's
// programs: its T3 or Claude session is gone.
import { basename } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { parseStat } from '@/core/utils/proc-stat.ts';

export const ORPHAN_HOURS = 2;
export const TICKS = 100; // the kernel's USER_HZ: /proc/<pid>/stat counts start times in these
export const STOP_WAIT_MS = 5_000; // how long a SIGTERM'd process gets to leave /proc before it counts as not stopped
export const SUPERVISOR = 'supervisorctl -c /etc/agent-supervisord.conf';

export interface Proc {
  pid: number; // the host's
  inner: number; // the container's own pid (1 is its init)
  parent: number; // the host's pid of its parent
  state: string; // R, S, D, Z, ...
  start: number; // ticks after boot
  uid: number;
  argv: string[];
  cwd: string; // as the container sees it
}

// A process from the text of its /proc/<pid> files.
export function procOf(pid: number, stat: string, status: string, cmdline: string, cwd: string): Proc {
  const parsed = parseStat(stat);
  const nspid = /^NSpid:\s*(.*)$/m.exec(status)?.[1]?.trim().split(/\s+/).at(-1);
  const uid = /^Uid:\s*(\d+)/m.exec(status)?.[1];
  return {
    pid,
    inner: Number(nspid ?? pid),
    parent: parsed.parent,
    state: parsed.state,
    start: parsed.start,
    uid: Number(uid ?? -1),
    argv: cmdline.split('\0').filter(Boolean),
    cwd,
  };
}

// The btime line of /proc/stat (epoch seconds there), as epoch ms.
export const bootOf = (stat: string): number => Number(/^btime (\d+)$/m.exec(stat)?.[1] ?? 0) * SECOND_MS;

// What kind of throwaway process it is, or undefined when it is none the cleanup stops.
export function kindOf(argv: readonly string[]): string | undefined {
  const prog = basename(argv[0] ?? '');
  const rest = argv.slice(1);
  if (/^(chrome|chromium|chromium-browser|google-chrome|headless_shell|chrome-headless-shell)$/.test(prog)) {
    return prog.includes('headless') || rest.some((a) => a.startsWith('--headless')) ? 'headless browser' : undefined;
  }
  if (prog === 'bun' && rest[0] === 'test') return 'bun test';
  if (['vitest', 'jest'].includes(prog) || rest.some((a) => /(^|\/)(vitest|jest)(\.m?js)?$/.test(a))) return 'test run';
  if (rest.some((a) => /(^|\/)playwright(\.m?js)?$/.test(a)) && rest.includes('test')) return 'test run';
  if (['node', 'bun', 'npm', 'npx', 'bunx', 'pnpm', 'yarn', 'tsx'].includes(prog)) return prog;
  return undefined;
}

// The worktree (a key of `done`) the folder is in, if any.
export function worktreeOf(cwd: string, done: Map<string, number | null>): string | undefined {
  for (const wt of done.keys()) if (cwd === wt || cwd.startsWith(`${wt}/`)) return wt;
  return undefined;
}

export function descendants(all: readonly Proc[], pid: number): Proc[] {
  const out: Proc[] = [];
  for (const c of all.filter((p) => p.parent === pid)) out.push(c, ...descendants(all, c.pid));
  return out;
}

// supervisord's own pid and its programs' (the container's pids) from `pid && pid all`'s output; undefined when it
// can't say.
export function supervisedPids(code: number, out: string): Set<number> | undefined {
  const pids = out
    .split(/\s+/)
    .filter((x) => /^\d+$/.test(x))
    .map(Number);
  return code === 0 && pids.length ? new Set(pids) : undefined;
}

// Zombies only need their parent to collect them: the ones whose orphaned parent was stopped go with it.
export function zombieItems(
  agent: string,
  zombies: readonly Proc[],
  init: number,
  stopped: Set<number>,
): CleanupItem[] {
  const groups: [CleanupItem['outcome'], string, number][] = [
    ['cleaned', 'their orphaned parent was stopped', zombies.filter((z) => stopped.has(z.parent)).length],
    ['skipped', "the container's init collects them", zombies.filter((z) => z.parent === init).length],
    [
      'skipped',
      "their parent is still running and hasn't collected them",
      zombies.filter((z) => z.parent !== init && !stopped.has(z.parent)).length,
    ],
  ];
  return groups
    .filter(([, , n]) => n > 0)
    .map(([outcome, why, n]) => ({
      kind: 'zombie',
      agent,
      name: `${n} zombie process${n === 1 ? '' : 'es'}`,
      outcome,
      why,
      bytes: 0,
    }));
}
