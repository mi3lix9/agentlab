// The gate's side of the admin audit log: an admin opening an agent that is not theirs is written down before they are
// let in; when the line cannot be written, they are not let in. A person already inside is written down again only
// after USE_WINDOW_MS, so a page of requests is one line.
import type { AuditEvent, AuditLog } from '@agentlab/platform/audit';
import type { Logger } from '@agentlab/platform/log';
import { Context, Effect, Layer } from 'effect';

export const USE_WINDOW_MS = 10 * 60_000;

export type Seen = Omit<AuditEvent, 'service' | 'action'>;

export interface SessionsAudit {
  // an admin chose another person's agent (the view switch); false when it could not be written down
  readonly opened: (seen: Seen) => Effect.Effect<boolean>;
  // an admin's request reached another person's agent; false when it could not be written down
  readonly used: (seen: Seen) => Effect.Effect<boolean>;
}

export class SessionsAuditService extends Context.Service<SessionsAuditService, SessionsAudit>()(
  'agentlab/sessions/SessionsAuditService',
) {
  // `log` undefined keeps no log (a gate without GATE_AUDIT)
  static make(log: AuditLog | undefined, logger: Logger, now: () => number = Date.now): SessionsAudit {
    const lastUse = new Map<string, number>();
    const write = (event: AuditEvent): Effect.Effect<boolean> =>
      log
        ? Effect.match(log.record(event), {
            onFailure: (error) => {
              logger.error(`admin audit log: ${error.message}`);
              return false;
            },
            onSuccess: () => true,
          })
        : Effect.succeed(true);
    return {
      opened: (seen) => write({ service: 'gate', action: 'agent.open', ...seen }),
      used: (seen) => {
        const key = `${seen.who}|${seen.target}`;
        const last = lastUse.get(key);
        if (last !== undefined && now() - last < USE_WINDOW_MS) return Effect.succeed(true);
        return Effect.map(write({ service: 'gate', action: 'agent.use', ...seen }), (done) => {
          if (done) lastUse.set(key, now());
          return done;
        });
      },
    };
  }

  static layer(audit: SessionsAudit): Layer.Layer<SessionsAuditService> {
    return Layer.succeed(SessionsAuditService, audit);
  }
}
