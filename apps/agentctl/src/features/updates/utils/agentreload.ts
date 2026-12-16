// An agent's code deploy without recreating its container: the releases folder is mounted into it (render.ts), the
// Accounts app runs from /opt/agentlab/app (a link to `releases/current`) and each command from its bundle in the
// release's bin/ (linked from /usr/local/bin). Only agentlab's own supervisor programs restart, so T3, the chats and
// everything else in the container keep running. Each program has a key (reload.ts records it): the files it runs.
// This file holds what needs no machine: the programs and how supervisorctl's text reads.
import { STEADY_S } from './codekey.ts';

export const SUPERVISOR = ['supervisorctl', '-c', '/etc/agent-supervisord.conf'];
export const ACCOUNTS_HEALTH = 'http://localhost:8790/health';

export const RESTART_S = 120; // a program's restart waits this long for the program to stop
export const EXEC_S = 30; // a docker exec into an agent that only reads (status, a health check, a log) waits this long
export const TIMED_OUT = 124; // what a command that ran out of time answers with (the shell's timeout)

export interface Program {
  name: string; // the supervisor program
  bin?: string; // its command's bundle in the release's bin/; else it runs the Accounts app
  optional?: boolean; // started only on demand: restarted only while it runs
}

export const PROGRAMS: Program[] = [
  { name: 'accounts' },
  { name: 'code-mode', optional: true },
  { name: 'agent-worker', bin: 'agent-worker' },
  { name: 'shim-sync', bin: 'agent-shim-sync' },
  { name: 'docker-proxy', bin: 'docker-on-demand' },
];

export const supervisor = (container: string, ...args: string[]): string[] => [
  'docker',
  'exec',
  container,
  ...SUPERVISOR,
  ...args,
];

export interface Status {
  state: string;
  uptime: number;
}

// '' once every program runs and has stayed up STEADY_S; else why not.
export function whyNotSteady(seen: Record<string, Status>, names: string[]): string {
  const bad = names.filter((n) => seen[n]?.state !== 'RUNNING');
  const young = names.filter((n) => (seen[n]?.uptime ?? 0) < STEADY_S);
  if (bad.length) return bad.map((n) => `${n} ${seen[n]?.state ?? 'is missing'}`).join(', ');
  if (young.length) return `${young.join(', ')} not steady yet`;
  return '';
}

// What a restart that failed says: the programs that did not restart and the end of what each printed.
export function restartFailed(agent: string, failed: [string, number, string][]): string {
  return `restarting ${failed.map(([n]) => n).join(', ')} in agent ${agent} failed: ${failed.map(([, , out]) => out.slice(-300)).join('; ')}`;
}

// A program's state and, when it runs, for how long (from `supervisorctl status`).
export function parseStatus(text: string): Record<string, Status> {
  const out: Record<string, Status> = {};
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+([A-Z]+)\s*(.*)$/.exec(line.trim());
    if (!m) continue;
    const up = /uptime (\d+):(\d+):(\d+)/.exec(m[3] ?? '');
    const uptime = up ? Number(up[1]) * 3600 + Number(up[2]) * 60 + Number(up[3]) : 0;
    out[m[1] ?? ''] = { state: m[2] ?? '', uptime };
  }
  return out;
}
