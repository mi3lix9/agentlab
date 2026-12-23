// The admin audit trail: one JSON line per admin action on what is someone else's (an agent opened, a secret read),
// appended to a file on the host that only root and the writing service read. A line names who, what, from where and
// when; never a value.
import { Effect } from 'effect';
import { appendFileSync } from 'node:fs';

const MAX = 200; // a field is cut here, so one line stays a line

export type AuditAction = 'agent.open' | 'agent.use' | 'secret.read';

export interface AuditEvent {
  readonly service: 'gate' | 'hub';
  readonly action: AuditAction;
  readonly who: string; // the admin's email
  readonly target: string; // the agent id, or the secret's name
  readonly owner?: string; // an agent's owner
  readonly from: string; // the request's X-Forwarded-For, as the edge saw it
  readonly host?: string;
}

export class AuditUnavailable extends Error {
  override readonly name = 'AuditUnavailable';
  constructor(path: string, cause: unknown) {
    super(`the audit log ${path} cannot be written`, { cause });
  }
}

export interface AuditLog {
  // writes the line before the action goes on; fails when it cannot
  record(event: AuditEvent): Effect.Effect<void, AuditUnavailable>;
}

function cut(text: string | undefined): string | undefined {
  return text === undefined ? undefined : text.slice(0, MAX);
}

export function auditLine(event: AuditEvent, at = new Date()): string {
  const { service, action, who, target, owner, from, host } = event;
  const line = {
    at: at.toISOString(),
    service,
    action,
    who: cut(who),
    target: cut(target),
    owner: cut(owner),
    from: cut(from),
    host: cut(host),
  };
  return `${JSON.stringify(line)}\n`;
}

// The log at `path` (opened for appending on every line, created 0600); '' is no log (a test, a setup without one).
export function auditLog(path: string): AuditLog | undefined {
  if (!path) return undefined;
  return {
    record: (event) =>
      Effect.try({
        try: () => {
          appendFileSync(path, auditLine(event), { flag: 'a', mode: 0o600 });
        },
        catch: (error) => new AuditUnavailable(path, error),
      }),
  };
}
