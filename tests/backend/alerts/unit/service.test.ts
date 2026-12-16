// Homelab alerts: each host notice goes once to every admin whose phone is linked, not muted and has that kind on; a
// notice raised while the hub was down still goes, old ones never; the kinds are an admin's switches.
import { beforeEach, describe, expect, test } from 'bun:test';
import type { AlertNotice } from '@agentlab/core/host';
import { Effect } from 'effect';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { AlertsService, BACKLOG_MS } from '#backend/src/features/alerts/index.ts';
import type { Ping } from '#backend/src/features/push/index.ts';
import { get, post, proved, testHub, type Answer, type TestHub } from '#tests/backend/support/hub/harness.ts';

const ADMIN = proved('admin@example.com');
const SARA = proved('sara@example.com');

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

function notice(id: string, at: number, over: Partial<AlertNotice> = {}): AlertNotice {
  return {
    id,
    at,
    kind: 'memory',
    key: 'memory',
    phase: 'alert',
    title: 'Memory pressure high',
    body: '4% available',
    ...over,
  };
}

interface Looking {
  round: (at: number) => Promise<number>;
}

function alertsWith(list: AlertNotice[], admins = ['admin@example.com', 'boss@example.com']): [Looking, Ping[]] {
  const sent: Ping[] = [];
  const service = Effect.runSync(
    Effect.service(AlertsService).pipe(
      Effect.provide(
        AlertsService.layer({
          settings: t.hub.push,
          sent: t.hub.sent,
          notices: () => Promise.resolve(list),
          admins: () => admins,
          deliver: (p) => {
            sent.push(p);
            return Promise.resolve();
          },
        }),
      ),
    ),
  );
  return [{ round: (at) => Effect.runPromise(service.round(at)) }, sent];
}

describe('the alert loop', () => {
  test('each notice once, to linked admins only, with a recovery note', async () => {
    t.hub.push.update('admin@example.com', { device_key: 'AdminKey' });
    const now = 1_800_000_000_000;
    const list = [notice('a', now - 5 * SECOND_MS)];
    const [alerts, sent] = alertsWith(list);
    expect(await alerts.round(now)).toBe(1); // boss has no phone linked
    expect(sent.map((p) => [p.person, p.title, p.level, p.kind])).toEqual([
      ['admin@example.com', '🧠 Memory pressure high', 'timeSensitive', 'alert-memory'],
    ]);
    expect(await alerts.round(now + 10 * SECOND_MS)).toBe(0);
    list.push(notice('b', now + 5 * MINUTE_MS, { phase: 'recovered', title: 'Memory back to normal' }));
    await alerts.round(now + 5 * MINUTE_MS + 10 * SECOND_MS);
    expect(sent.at(-1)?.title).toBe('✅ Memory back to normal');
    expect(sent.at(-1)?.level).toBe('active');
  });

  test('a quiet notice goes without breaking through Focus', async () => {
    t.hub.push.update('admin@example.com', { device_key: 'AdminKey' });
    const now = 1_800_000_000_000;
    const [alerts, sent] = alertsWith([
      notice('q', now, {
        key: 'memory:files-sara',
        title: "sara's File Browser is at its 256 MB memory limit",
        quiet: true,
      }),
    ]);
    await alerts.round(now);
    expect(sent.map((p) => [p.title, p.level])).toEqual([
      ["🧠 sara's File Browser is at its 256 MB memory limit", 'active'],
    ]);
  });

  test('a first start sends what was raised lately (the host just came back), not old backlog', async () => {
    t.hub.push.update('admin@example.com', { device_key: 'AdminKey' });
    const now = 1_800_000_000_000;
    const [alerts, sent] = alertsWith([
      notice('old', now - BACKLOG_MS - MINUTE_MS),
      notice('w', now - 2 * MINUTE_MS, {
        kind: 'watchdog',
        key: 'watchdog',
        title: 'The host froze and was restarted',
      }),
    ]);
    await alerts.round(now);
    expect(sent.map((p) => p.title)).toEqual(['🐕 The host froze and was restarted']);
  });

  test('muted, or the kind switched off: nothing goes', async () => {
    t.hub.push.update('admin@example.com', { device_key: 'AdminKey', muted: true });
    const now = 1_800_000_000_000;
    const [alerts, sent] = alertsWith([notice('a', now)]);
    await alerts.round(now);
    t.hub.push.update('admin@example.com', { muted: false });
    const off = { ...t.hub.push.settings('admin@example.com').alerts, memory: false };
    t.hub.push.update('admin@example.com', { alerts: off });
    const [later, more] = alertsWith([notice('b', now + SECOND_MS)]);
    await later.round(now + 2 * SECOND_MS);
    expect([...sent, ...more]).toEqual([]);
  });

  test('a phone Bark has no push token for: nothing goes until it is fixed', async () => {
    const reregister = { at: 1, reason: 'failed to get device token: device token invalid' };
    t.hub.push.update('admin@example.com', { device_key: 'AdminKey', reregister });
    const now = 1_800_000_000_000;
    const [alerts, sent] = alertsWith([notice('a', now)]);
    await alerts.round(now);
    expect(sent).toEqual([]);
  });
});

function said(a: Answer): unknown {
  const body = a.json as { message?: unknown; error?: unknown };
  return a.status === 200 ? body.message : body.error;
}

describe('the switches', () => {
  test('an admin turns a kind off and on; someone else sees none and may not', async () => {
    const page = async (who: Record<string, string>): Promise<unknown> =>
      ((await get(t, '/api/notifications', who)).json as { alerts: unknown }).alerts;
    expect(await page(ADMIN)).toEqual({ memory: true, autoheal: true, services: true, watchdog: true, storage: true });
    expect(said(await post(t, '/api/notify/alert', { kind: 'services' }, ADMIN))).toBe('Alert off.');
    expect(await page(ADMIN)).toMatchObject({ services: false, memory: true });
    expect(said(await post(t, '/api/notify/alert', { kind: 'services' }, ADMIN))).toBe('Alert on.');
    expect(said(await post(t, '/api/notify/alert', { kind: 'nope' }, ADMIN))).toBe('Which alert?');
    expect(await page(SARA)).toBeNull();
    expect(String(said(await post(t, '/api/notify/alert', { kind: 'memory' }, SARA)))).toContain('admins only');
  });
});
