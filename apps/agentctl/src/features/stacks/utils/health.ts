// Agent readiness: each container's own health check, not just "running"; and the checks doctor reports (Checks).
// Looking at the containers is health.service.ts; this is what their state means.
import { isObject, str } from '@/core/util.ts';

export const READY_S = 20 * 60;
export const MISSING_GRACE_S = 120; // a Coolify rollout removes the old container before it creates the new one

export type AgentState = 'healthy' | 'starting' | 'unhealthy' | 'exited' | 'missing';
export type Severity = 'ok' | 'info' | 'warning' | 'error'; // 'ok' only on a passed check

export interface Check {
  id: string;
  ok: boolean;
  severity: Severity;
  message: string;
  fix: string;
}

export class Checks {
  readonly items: Check[] = [];

  add(id: string, ok: unknown, message: string, fix = '', severity: Severity = 'error'): void {
    this.items.push({ id, ok: Boolean(ok), severity: ok ? 'ok' : severity, message, fix: ok ? '' : fix });
  }

  // A check this user may not see (root-only files, nft, the Docker socket): a warning, not a failure.
  sudo(id: string, what: string): void {
    this.add(id, false, `not checked without root: ${what}`, 'run `sudo agentctl doctor` to include it', 'warning');
  }
}

// A container's State out of `docker inspect -f '{{json .State}}'` ({} when there is none).
export function parseState(rc: number, out: string): Record<string, unknown> {
  if (rc !== 0) return {};
  try {
    const got: unknown = JSON.parse(out);
    return isObject(got) ? got : {};
  } catch {
    return {};
  }
}

export function words(v: unknown): string {
  return (typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v))
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

// [state, detail] of an agent's container from its State: healthy, starting, unhealthy or exited; detail is the last
// health-check output.
export function agentStateOf(st: Record<string, unknown>): [AgentState, string] {
  const status = st['Status'];
  const error = words(st['Error'] || '').slice(-300);
  if ((status === 'created' || status === 'restarting') && !error) {
    return ['starting', `${status} (Coolify or Docker is still bringing it up)`];
  }
  if (status !== 'running') {
    return [
      'exited',
      error || `${typeof status === 'string' && status ? status : 'unknown'} (exit ${str(st['ExitCode'] ?? '?')})`,
    ];
  }
  const health = isObject(st['Health']) ? st['Health'] : {};
  const log = Array.isArray(health['Log']) ? (health['Log'] as unknown[]) : [];
  const last = log.at(-1);
  const detail = isObject(last) ? words(last['Output'] ?? '').slice(-300) : '';
  const hs = health['Status'];
  return [(typeof hs === 'string' && hs ? hs : 'healthy') as AgentState, detail];
}

// [state, detail] of one agentlab-core (or Docket) service's container from its State.
export function serviceStateOf(st: Record<string, unknown>): [string, string] {
  if (st['Status'] !== 'running' || st['Restarting']) {
    const status = st['Restarting'] ? 'restarting' : str(st['Status'] ?? 'unknown');
    return [status, words(st['Error'] || `exit ${str(st['ExitCode'] ?? '?')}`).slice(-300)];
  }
  const health = isObject(st['Health']) ? st['Health']['Status'] : undefined;
  return [typeof health === 'string' && health ? health : 'running', ''];
}

// The stacks and their services the core checks look at (their names come from the rendering).
export function coreCheck(c: Checks, label: string, service: string, [s, detail]: [string, string]): void {
  const ok = s === 'running' || s === 'healthy';
  c.add(
    `${label}-${service}`,
    ok,
    `${label} ${service} ${s}${detail ? `: ${detail}` : ''}`,
    'agentctl apply; if it stays down, docker logs on it',
    s === 'starting' ? 'warning' : 'error',
  );
}

// The check for one agent's state.
export function agentCheck(c: Checks, id: string, [s, detail]: [AgentState, string]): void {
  if (s === 'healthy') {
    c.add(`agent-health-${id}`, true, `${id} healthy`);
  } else if (s === 'starting') {
    c.add(
      `agent-health-${id}`,
      false,
      `${id} still starting (a first start downloads its tools)`,
      'wait a few minutes; if it stays starting, see its log (docker logs) and restart it',
      'warning',
    );
  } else {
    c.add(
      `agent-health-${id}`,
      false,
      `${id} ${s}${detail ? `: ${detail}` : ''}`,
      'see its log (docker logs), then agentctl apply',
    );
  }
}
