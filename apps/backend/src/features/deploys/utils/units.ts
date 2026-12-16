// What agentctl as a job needs, apart from running it (applier.service.ts runs it in a transient systemd unit of its
// own, so a watcher restart, an update of the host app or a crash never cuts it off). The job keeps where its run is
// (unit, log, exit-code file) in its data, so a job picked up again after its worker died follows the same run instead
// of starting a second one.
import { join } from 'node:path';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { z } from 'zod';
import type { Host } from '@/core/host-context.ts';

export const LOST_AFTER_MS = 15 * SECOND_MS; // a unit gone this long after its start with no exit code
export const RUN_AND_KEEP_EXIT = '"$@"; echo $? > "$0"'; // sh -c: run agentctl, then write its exit code to the file in $0

// A run under way, kept in the job's data. One saved by a release that counted in seconds (`startedAt`) is read as ms.
export const UnitRun = z.preprocess(
  (raw) => {
    if (typeof raw !== 'object' || raw === null || !('startedAt' in raw) || 'startedMs' in raw) return raw;
    const { startedAt, ...rest } = raw;
    return typeof startedAt === 'number' ? { ...rest, startedMs: Math.round(startedAt * SECOND_MS) } : raw;
  },
  z.object({
    unit: z.string(),
    rc: z.string(), // the file its exit code lands in
    log: z.string(),
    from: z.number(), // where this run's output starts in the log (a job's tries share one log)
    startedMs: z.number(), // epoch ms
  }),
);
export type UnitRun = z.infer<typeof UnitRun>;

export interface Ended {
  code: number;
  output: string; // this run's part of the log
}

export function logPath(host: Host, jobId: string): string {
  return join(host.paths.watch, 'jobs', `${jobId}.log`);
}

export function unitName(jobId: string, attempt: number): string {
  return `agentlab-job-${jobId}-${attempt}`;
}

// What agentctl in a unit needs from the watcher's own environment: a transient unit starts with systemd's, not ours,
// and the Python timers' units named the config (--config) too.
export function agentctlEnv(env: Record<string, string | undefined> = process.env): string[] {
  return ['AGENTLAB_CONFIG', 'AGENTLAB_CLUSTER'].flatMap((k) => (env[k] ? [`--setenv=${k}=${env[k]}`] : []));
}

// Every agentctl run sits in the agents' pool, capped: an update's install or a backup's archive never takes the host.
// a run that is stopped (or past its RuntimeMaxSec) is killed 60 s later, so a frozen one cannot hold the unit's name
export const AGENTCTL_LIMITS = [
  'Slice=agentlab.slice',
  'MemoryHigh=3G',
  'MemoryMax=4G',
  'MemorySwapMax=0',
  'TimeoutStopSec=60',
];

// The command that starts `agentctl <argv>` in its unit (with `props`, systemd properties), its output appended to `log`
// and its exit code kept in `rc`.
export function unitCommand(
  unit: string,
  log: string,
  rc: string,
  agentctl: string,
  argv: readonly string[],
  props: readonly string[],
): string[] {
  return [
    'systemd-run',
    '--unit',
    unit,
    '--collect',
    ...agentctlEnv(),
    '-p',
    `StandardOutput=append:${log}`,
    '-p',
    `StandardError=append:${log}`,
    ...[...AGENTCTL_LIMITS, ...props].flatMap((p) => ['-p', p]),
    '/bin/sh',
    '-c',
    RUN_AND_KEEP_EXIT,
    rc,
    agentctl,
    ...argv,
  ];
}

// The exit code a run's file holds; anything that is not a whole number is a failure.
export function exitCodeOf(text: string): number {
  const code = Number(text.trim());
  return Number.isInteger(code) ? code : 1;
}

export const DETAIL_LINES = 10; // how many of an error's indented lines a summary keeps

// What's worth showing: agentctl's error with the indented lines it lists under it, else its last warning, else 'Done.'.
export function summary(text: string, ok: boolean): string {
  const raw = text.split('\n');
  for (let i = raw.length - 1; i >= 0; i--) {
    const line = raw[i]?.trim() ?? '';
    if (!line.startsWith('error: ') && !line.startsWith('needs action: ')) continue;
    const details: string[] = [];
    for (const next of raw.slice(i + 1)) {
      if (!/^\s+\S/.test(next)) break;
      details.push(next.trimEnd());
    }
    const kept = details.slice(0, DETAIL_LINES);
    if (details.length > kept.length) kept.push(`  and ${details.length - kept.length} more`);
    return [line.slice(line.indexOf(': ') + 2), ...kept].join('\n');
  }
  const lines = raw.map((l) => l.trim()).filter(Boolean);
  if (ok) {
    const warned = lines.filter((l) => l.startsWith('! ')).map((l) => l.slice(2));
    return warned.at(-1) ?? 'Done.';
  }
  return lines.at(-1) ?? '';
}

// agentctl --json's one object in a run's output: {ok, error, messages, ...}.
export function jsonReply(text: string): { ok: boolean; message: string } | undefined {
  const at = text.indexOf('{');
  if (at < 0) return undefined;
  try {
    const reply = JSON.parse(text.slice(at)) as { ok?: unknown; error?: unknown; messages?: unknown };
    const messages = Array.isArray(reply.messages) ? reply.messages.map(String) : [];
    const error = typeof reply.error === 'string' ? reply.error : '';
    return { ok: reply.ok === true, message: error || messages.join('; ') || 'done' };
  } catch {
    return undefined;
  }
}
