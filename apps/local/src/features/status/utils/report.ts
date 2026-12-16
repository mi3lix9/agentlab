// What `status` and `show` found, and the lines they say about it.
import { paired, type Config } from '@/core/utils/config.ts';
import { NOT_SET_UP } from '@/core/utils/messages.ts';
import type { Running } from '@/core/utils/running.ts';

export type Report =
  | { kind: 'not-set-up' }
  | { kind: 'set-up'; config: Config; running: Running | undefined; lines: string[]; logFile: string };

export type Shown =
  | { kind: 'not-set-up' }
  | { kind: 'not-paired' }
  | { kind: 'paired'; address: string; token: string; running: boolean };

const NOT_PAIRED = 'Not paired with a hub yet: run the command from the hub’s sheet.';

export function since(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} days`;
}

function runningLine(r: Running, now: number): string {
  const check = r.check
    ? r.check.ok
      ? `last check ${since(r.check.at, now)} ago: works`
      : `last check ${since(r.check.at, now)} ago failed: ${r.check.why}`
    : 'not checked yet';
  const line = `Running for ${since(r.startedAt, now)} · process ${r.pid} · ${r.address || 'no address yet'} · ${check}`;
  return r.phase === 'failed' ? `${line}${r.error && r.error !== r.check?.why ? ` · ${r.error}` : ''}` : line;
}

export function statusLines(report: Report, now = Date.now()): string[] {
  if (report.kind === 'not-set-up') return [NOT_SET_UP];
  const out: string[] = [];
  if (!paired(report.config)) out.push(NOT_PAIRED);
  else if (!report.running) out.push('Stopped. agentlab-local starts it.');
  else out.push(runningLine(report.running, now));
  if (report.lines.length) out.push(`Log: ${report.logFile}\n${report.lines.join('\n')}`);
  return out;
}

export function shownLines(shown: Shown): string[] {
  if (shown.kind === 'not-set-up') return [NOT_SET_UP];
  if (shown.kind === 'not-paired') return [NOT_PAIRED];
  const lines = ['Connector address', shown.address, '', 'Token', shown.token];
  return shown.running ? lines : [...lines, '\nIt isn’t running now: agentlab-local starts it.'];
}
