// The hub's side of an alert: each notice the host raised goes to every admin whose phone is linked, not muted and has
// that kind on. What has gone out is remembered in hub.db, so a notice raised while the hub was down (the host just
// came back) still goes out once, and a hub's first start sends no old backlog (service.ts does it; these are its rules).
import type { AlertNotice } from '@agentlab/core/host';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { ping, type Ping, type PushApi, type SentApi } from '@/features/push/index.ts';

export const POLL_MS = 10 * SECOND_MS;
export const BACKLOG_MS = 30 * MINUTE_MS; // a first start sends notices this recent, no older

const ICONS: Readonly<Record<AlertNotice['kind'], string>> = {
  memory: '🧠',
  autoheal: '🩹',
  services: '🛑',
  watchdog: '🐕',
  storage: '💾',
};

export interface Sources {
  settings: PushApi;
  sent: SentApi;
  notices: () => Promise<AlertNotice[]>;
  admins: () => readonly string[];
  deliver: (p: Ping) => Promise<unknown>;
  url?: string; // where a push opens
}

export function pingOf(url: string, person: string, n: AlertNotice): Ping {
  const alert = n.phase === 'alert';
  return ping({
    person,
    title: `${alert ? ICONS[n.kind] : '✅'} ${n.title}`,
    body: n.body,
    subtitle: 'Homelab',
    level: alert && !n.quiet ? 'timeSensitive' : 'active',
    group: 'homelab',
    kind: `alert-${n.kind}`,
    url,
  });
}
