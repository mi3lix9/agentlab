// What the hub keeps to reach a person: their browsers' web push subscriptions, their iPhone's Bark settings, the log
// of what was sent to it, and what the senders have already sent (so a restart sends nothing twice).
import { check, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { ALERT_KINDS } from '@agentlab/core/host';
import { oneOf } from '@agentlab/platform/db';
import { rowOwners } from '@/features/people/index.ts';

const person = () =>
  text('email')
    .notNull()
    .references(() => rowOwners.email, { onDelete: 'cascade' });

export const pushSubscriptions = sqliteTable(
  'push_subscriptions',
  {
    endpoint: text('endpoint').primaryKey(),
    email: person(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdMs: integer('created_ms').notNull(),
  },
  (t) => [index('push_subscriptions_email').on(t.email, t.createdMs)],
);

export const barkDevices = sqliteTable('bark_devices', {
  email: text('email')
    .primaryKey()
    .references(() => rowOwners.email, { onDelete: 'cascade' }),
  deviceKey: text('device_key').notNull(),
  sound: text('sound').notNull(),
  muted: integer('muted', { mode: 'boolean' }).notNull(),
  minMinutes: integer('min_minutes').notNull(),
  encrypt: integer('encrypt', { mode: 'boolean' }).notNull(),
  encKey: text('enc_key').notNull(),
  encIv: text('enc_iv').notNull(),
  // both set while Bark has no push token for the key: the phone must add the server again
  reregisterAtMs: integer('reregister_at_ms'),
  reregisterReason: text('reregister_reason'),
});

// The homelab alerts an admin switched off or on; a kind with no row is on (a kind added later starts on).
export const barkAlerts = sqliteTable(
  'bark_alerts',
  {
    email: text('email')
      .notNull()
      .references(() => barkDevices.email, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ALERT_KINDS }).notNull(),
    on: integer('on', { mode: 'boolean' }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.email, t.kind] }), check('bark_alerts_kind', oneOf('kind', ALERT_KINDS))],
);

export const notifyLog = sqliteTable(
  'notify_log',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    email: person(),
    atMs: integer('at_ms').notNull(),
    kind: text('kind').notNull(),
    profile: text('profile').notNull(),
    title: text('title').notNull(),
    subtitle: text('subtitle').notNull(),
    body: text('body').notNull(),
    ok: integer('ok', { mode: 'boolean' }).notNull(),
    detail: text('detail').notNull(),
  },
  (t) => [index('notify_log_email_at').on(t.email, t.atMs)],
);

// What a sender has sent or seen: kind 'web-push' (key '<email>\n<case>': a case waiting at the last look), 'alert'
// (key: the notice id, at_ms its time), 'ping-runs' and 'ping-requests' (key: the agent, at_ms its watermark),
// 'ping-thread' (key: the chat, at_ms its last ping).
export const sent = sqliteTable(
  'sent',
  {
    kind: text('kind').notNull(),
    key: text('key').notNull(),
    atMs: integer('at_ms').notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.key] })],
);
