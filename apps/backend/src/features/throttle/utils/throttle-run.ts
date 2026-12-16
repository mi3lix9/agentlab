// agent-throttle-run <tool> <real tool> <args...>: runs one heavy command (a build, a test run, an install) the throttle
// shim sent here, once the host's broker says go, and reports its peak memory so the broker learns it; when the broker
// refuses it (the disk budget is full) it fails with the broker's reason. Without a live broker it waits until this
// agent's own memory has room. Runs the command at nice 19, so T3 (nice 10) comes first. (The run itself is
// run.service.ts; this is what it is made of.)
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SPOOL_DIR } from '@agentlab/platform/requests/spool';
import { Effect } from 'effect';

export const FALLBACK_ESTIMATE_MB = 1500;
export const LOCAL_HEADROOM_MB = 1024;
export const DAEMON_TOOLS = new Set(['docker']); // their work runs in a daemon outside the measured tree: don't learn from them
export const MB = 2 ** 20;
export const SIGNALS = ['SIGTERM', 'SIGHUP'] as const;

export interface Options {
  spool: string;
  cwd: string;
  cgroup: string; // this agent's cgroup folder
  proc: string;
  now: () => number; // epoch ms
  sleep: (ms: number) => Effect.Effect<void>;
}

export function defaults(): Options {
  return {
    spool: join(homedir(), SPOOL_DIR),
    cwd: process.cwd(),
    cgroup: '/sys/fs/cgroup',
    proc: '/proc',
    now: () => Date.now(),
    sleep: (ms) => Effect.sleep(ms),
  };
}

// [what the broker learns peaks under, the label the owner sees]; `project` is the repository the command runs in.
export function describe(tool: string, args: readonly string[], project: string): [string, string] {
  const command = [tool, ...args.filter((a) => !a.startsWith('-')).slice(0, 2)].join(' ');
  return [`${command} @ ${project}`, `${command} · ${project}`];
}

// Memory left under this agent's own limit from its cgroup's memory.max, memory.current and memory.stat (file cache
// counts as free); as good as unlimited when unknown.
export function roomOf(max: string, current: string, stat: string): number {
  const limit = max.trim();
  const used = Number(current);
  const rows = new Map(
    stat
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split(' ') as [string, string]),
  );
  if (!/^\d+$/.test(limit) || Number.isNaN(used)) return 1e6;
  return Math.floor((Number(limit) - used + Number(rows.get('file') ?? 0)) / MB);
}

// Ends this process as the command ended: its exit code, or the same signal.
export function exitAs(outcome: number | NodeJS.Signals): never {
  if (typeof outcome === 'number') process.exit(outcome);
  process.removeAllListeners(outcome);
  process.kill(process.pid, outcome);
  process.exit(128); // the signal was caught after all
}
