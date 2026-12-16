// The hub's side: homelab alerts to the admins' iPhones, the host watcher's notices (memory pressure, an autoheal
// restart, a service down, the freeze watchdog having fired), each one a `bark` job for every admin who wants it. The
// rules are utils/notify.ts; the host's side is applier.service.ts.
import type { AlertNotice } from '@agentlab/core/host';
import { wide } from '@agentlab/platform/log/wide';
import { Context, Effect, Layer } from 'effect';
import type { Ping } from '@/features/push/index.ts';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { BACKLOG_MS, pingOf, type Sources } from './utils/notify.ts';

export interface Alerts {
  // one look at the host's notices; how many pushes went out
  readonly round: (at?: number) => Effect.Effect<number, CheckFailed>;
  readonly ping: (person: string, notice: AlertNotice) => Ping;
}

export class AlertsService extends Context.Service<AlertsService, Alerts>()('agentlab/alerts/AlertsService') {
  static make(from: Sources): Alerts {
    // One look: every notice not yet sent goes to each admin who wants it; it is marked sent once handed on.
    const look = (at: number): Effect.Effect<number> =>
      Effect.promise(async () => {
        const kept = from.sent.alertsSent();
        const since = kept.at ?? at - BACKLOG_MS; // notices older than this are done
        if (kept.at === undefined) from.sent.addAlerts([{ id: '', at: since }]); // the first start's floor, kept as a row
        const fresh = (await from.notices()).filter((n) => n.at >= since && !kept.ids.has(n.id));
        let count = 0;
        for (const n of fresh) {
          for (const person of from.admins()) {
            const s = from.settings.settings(person);
            if (!s.device_key || s.reregister || s.muted || !s.alerts[n.kind]) continue;
            await from.deliver(pingOf(from.url ?? '', person, n));
            count += 1;
          }
          from.sent.addAlerts([{ id: n.id, at: n.at }]);
        }
        return count;
      });
    return {
      round: (at = Date.now()) =>
        look(at).pipe(
          Effect.catchDefect((error) => Effect.fail(failing('alerts')(error))),
          wide('hub.alerts.round'),
        ),
      ping: (person, notice) => pingOf(from.url ?? '', person, notice),
    };
  }

  static layer(from: Sources): Layer.Layer<AlertsService> {
    return Layer.succeed(AlertsService, AlertsService.of(AlertsService.make(from)));
  }
}
