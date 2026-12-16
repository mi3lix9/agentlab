// How the hub reaches a person: their browsers' web push subscriptions, their iPhone's Bark settings and the log of what
// went to it. Times are epoch ms.
import { ALERT_KINDS } from '@agentlab/core/host';
import { emailKey } from '@agentlab/core/person-rules';
import { Context, Effect, Layer } from 'effect';
import { HubBase } from '@/core/base.ts';
import { tokenless, type Result } from './utils/bark.ts';
import { NotASubscription } from './errors.ts';
import { PushRepository, type BarkRow } from './repository.ts';
import { ALERTS_ON, DEFAULTS, randomText, type BarkSettings, type Reregister } from './utils/settings.ts';
import type { Ping, Sent, Subscription } from './utils/types.ts';

export const MAX_SUBSCRIPTIONS = 10; // a person's devices
const HISTORY = 30; // pushes kept in a person's log

const settingsOf = (row: BarkRow, off: ReadonlySet<string>): BarkSettings => ({
  device_key: row.deviceKey,
  sound: row.sound,
  muted: row.muted,
  min_minutes: row.minMinutes,
  encrypt: row.encrypt,
  enc_key: row.encKey,
  enc_iv: row.encIv,
  alerts: Object.fromEntries(ALERT_KINDS.map((k) => [k, !off.has(k)])) as BarkSettings['alerts'],
  reregister:
    row.deviceKey && row.reregisterAtMs !== null
      ? { at: row.reregisterAtMs, reason: row.reregisterReason ?? '' }
      : null,
});

export class PushService extends Context.Service<
  PushService,
  {
    readonly people: Effect.Effect<string[]>; // everyone with a web push subscription
    readonly subscriptions: (email: string) => Effect.Effect<Subscription[]>;
    // adds this browser's subscription to the person's own (the newest MAX_SUBSCRIPTIONS)
    readonly subscribe: (email: string, sub: unknown) => Effect.Effect<string, NotASubscription>;
    readonly unsubscribe: (email: string, endpoint: string) => Effect.Effect<string>;
    readonly settings: (email: string) => Effect.Effect<BarkSettings>; // made with its encryption key the first time
    readonly reregister: (email: string) => Effect.Effect<Reregister | null>; // read without making the settings
    readonly update: (email: string, change: Partial<BarkSettings>) => Effect.Effect<BarkSettings>;
    readonly history: (email: string) => Effect.Effect<Sent[]>; // newest first
    readonly record: (p: Ping, result: Result) => Effect.Effect<void>;
    // a refusal for want of a push token marks the person's phone for re-registration; a push that went clears it
    readonly note: (email: string, result: Result) => Effect.Effect<void>;
  }
>()('agentlab/push/PushService', {
  make: Effect.gen(function* make() {
    const { now } = yield* HubBase;
    const repo = yield* PushRepository;
    const save = (email: string, s: BarkSettings): Effect.Effect<void> => {
      const mark = s.device_key ? s.reregister : null;
      return repo.saveBark(
        {
          email,
          deviceKey: s.device_key,
          sound: s.sound,
          muted: s.muted,
          minMinutes: s.min_minutes,
          encrypt: s.encrypt,
          encKey: s.enc_key,
          encIv: s.enc_iv,
          reregisterAtMs: mark ? mark.at : null,
          reregisterReason: mark ? mark.reason : null,
        },
        ALERT_KINDS.filter((kind) => s.alerts[kind] !== ALERTS_ON[kind]).map((kind) => ({
          email,
          kind,
          on: s.alerts[kind],
        })),
      );
    };
    const load = (email: string): Effect.Effect<BarkSettings> =>
      Effect.gen(function* loading() {
        const kept = yield* repo.bark(email);
        if (kept) {
          const off = new Set(kept.alerts.filter((a) => !a.on).map((a) => a.kind));
          return settingsOf(kept.device, off);
        }
        // made once; typed into Bark to turn on encryption
        const made = { ...DEFAULTS, enc_key: randomText(), enc_iv: randomText() };
        yield* save(email, made);
        return made;
      });
    const update = (email: string, change: Partial<BarkSettings>): Effect.Effect<BarkSettings> =>
      Effect.gen(function* updating() {
        const s = { ...(yield* load(email)), ...change };
        yield* save(email, s);
        return s;
      });
    const reregister = (email: string): Effect.Effect<Reregister | null> =>
      Effect.map(repo.bark(email), (kept) => (kept ? settingsOf(kept.device, new Set()).reregister : null));
    return {
      people: repo.people,
      subscriptions: (email) =>
        Effect.map(repo.subscriptions(emailKey(email)), (rows) =>
          rows.map((r) => ({ endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth }, at: r.createdMs })),
        ),
      subscribe: (email, sub) =>
        Effect.gen(function* subscribe() {
          const given = (typeof sub === 'object' && sub !== null ? sub : {}) as Record<string, unknown>;
          const endpoint = given['endpoint'];
          const keys = given['keys'] as Record<string, unknown> | undefined;
          const ok =
            typeof endpoint === 'string' &&
            endpoint.startsWith('https://') &&
            typeof keys === 'object' &&
            typeof keys['p256dh'] === 'string' &&
            typeof keys['auth'] === 'string';
          if (!ok) return yield* new NotASubscription({ message: 'Not a push subscription.' });
          yield* repo.addSubscription(
            {
              endpoint,
              email: emailKey(email),
              p256dh: String(keys['p256dh']),
              auth: String(keys['auth']),
              createdMs: now(),
            },
            MAX_SUBSCRIPTIONS,
          );
          return 'Notifications are on for this device.';
        }),
      unsubscribe: (email, endpoint) =>
        Effect.as(repo.removeSubscription(emailKey(email), endpoint), 'Notifications are off for this device.'),
      settings: (email) => load(emailKey(email)),
      reregister: (email) => reregister(emailKey(email)),
      update: (email, change) => update(emailKey(email), change),
      history: (email) =>
        Effect.map(repo.log(emailKey(email), HISTORY), (rows) =>
          rows.map((r) => ({
            at: r.atMs,
            kind: r.kind,
            profile: r.profile,
            title: r.title,
            subtitle: r.subtitle,
            body: r.body,
            ok: r.ok,
            detail: r.detail,
          })),
        ),
      // the log is a convenience: a full disk never stops a push
      record: (p, result) =>
        repo
          .addLog(
            {
              email: emailKey(p.person),
              atMs: now(),
              kind: p.kind,
              profile: p.profile,
              title: p.title,
              subtitle: p.subtitle,
              body: p.body.slice(0, 160),
              ok: result[0],
              detail: result[0] ? '' : result[1],
            },
            HISTORY,
          )
          .pipe(Effect.catchDefect(() => Effect.void)),
      note: (email, result) =>
        Effect.gen(function* noting() {
          const who = emailKey(email);
          if (tokenless(result)) {
            yield* update(who, { reregister: { at: now(), reason: result[1] } });
          } else if (result[0] && (yield* reregister(who))) {
            yield* update(who, { reregister: null });
          }
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PushRepository.layer));
}
