// Web push for what needs you (hub/tests/test_push.py): each person's own subscriptions, one notification per new case
// (never the message), encrypted as RFC 8291 says and signed with the hub's VAPID key; and the queue's senders.
import { beforeEach, describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from 'node:crypto';
import type { Senders } from '#backend/src/features/jobs/index.ts';
import { overview, waitingCases } from '#backend/src/features/overview/index.ts';
import {
  PushPusherService,
  b64,
  encrypt,
  ping,
  sendBark,
  sendNow,
  sendWebPush,
  type Cases,
  type Subscription,
  unb64,
} from '#backend/src/features/push/index.ts';
import { UnrecoverableError } from 'bullmq';
import {
  get,
  post,
  proved,
  refusal,
  testHub,
  viewAs,
  type Answer,
  type TestHub,
} from '#tests/backend/support/hub/harness.ts';

const SARA = proved('sara@example.com');

// What a POST said: its message, or why it was refused.
function said(a: Answer): unknown {
  const body = a.json as { message?: unknown; error?: unknown };
  return a.status === 200 ? body.message : body.error;
}

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

// The pusher over the hub's own settings and record of what was sent, looking at these cases
const pusherOf = (waiting: () => Cases) =>
  Effect.runSync(
    Effect.service(PushPusherService).pipe(
      Effect.provide(
        PushPusherService.layer({ background: t.background, cases: () => Promise.resolve(waiting()) }).pipe(
          Layer.provide(t.hub.pushLayer),
        ),
      ),
    ),
  );

// A browser's side: its key, its auth secret and the subscription it hands the hub.
function browser(): { ecdh: ReturnType<typeof createECDH>; auth: Buffer; sub: Subscription } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = Buffer.from('0123456789abcdef');
  const keys = { p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) };
  return { ecdh, auth, sub: { endpoint: 'https://push.example.com/send/abc', keys } as Subscription };
}

// What the browser does with a push (RFC 8291), to check the hub's side.
function decrypt(ecdh: ReturnType<typeof createECDH>, auth: Buffer, body: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const n = body[20] ?? 0;
  const asPublic = body.subarray(21, 21 + n);
  const ciphertext = body.subarray(21 + n);
  const uaPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, info, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(-16));
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
  expect(plain.at(-1)).toBe(2);
  return plain.subarray(0, -1);
}

function senders(fetcher: typeof fetch): Senders {
  return { webpush: t.hub.webpush, bark: t.hub.bark, push: t.hub.push, askBox: t.hub.companionApi, fetch: fetcher };
}

describe('web push', () => {
  test('a push reads back in the browser, and its signature holds', () => {
    const { ecdh, auth, sub } = browser();
    expect(decrypt(ecdh, auth, encrypt(sub, Buffer.from('{"title": "x"}'))).toString()).toBe('{"title": "x"}');
    const [token = '', k = ''] = t.hub.webpush
      .vapid(sub.endpoint)
      .replace(/^vapid t=/, '')
      .split(', k=');
    const [head = '', claims = '', sig = ''] = token.split('.');
    expect((JSON.parse(unb64(claims).toString()) as { aud: string }).aud).toBe('https://push.example.com');
    const raw = unb64(k);
    const jwk = { kty: 'EC', crv: 'P-256', x: b64(raw.subarray(1, 33)), y: b64(raw.subarray(33, 65)) };
    const signer = createPublicKey({ key: jwk, format: 'jwk' });
    const holds = verify(
      'sha256',
      Buffer.from(`${head}.${claims}`),
      { key: signer, dsaEncoding: 'ieee-p1363' },
      unb64(sig),
    );
    expect(holds).toBe(true);
    expect(k).toBe(t.hub.webpush.publicKey()); // one key, kept
  });

  test("subscriptions are each person's own", async () => {
    const { sub } = browser();
    const insecure = await post(t, '/api/push/subscribe', { subscription: { endpoint: 'http://insecure' } }, proved());
    expect(insecure.status).toBe(400);
    expect((await post(t, '/api/push/subscribe', { subscription: sub }, proved())).status).toBe(200);
    expect(((await get(t, '/api/push', proved())).json as { devices: number }).devices).toBe(1);
    expect(((await get(t, '/api/push', proved('sara@example.com'))).json as { devices: number }).devices).toBe(0);
    expect(t.hub.push.people()).toContain('admin@example.com');
  });

  test('one notification per new case, with who and where but never the message', async () => {
    const cases = waitingCases(viewAs(t), 'admin@example.com'); // scout works for the admin agent
    expect(new Set(Object.keys(cases))).toEqual(new Set(['scout/t2', 'scout/ask|C0REQ:7.1']));
    const omar = cases['scout/ask|C0REQ:7.1'] ?? {};
    expect([omar['title'], omar['body']]).toEqual(['Scout needs your OK', 'Omar is waiting']);
    expect(omar['url']).toBe('/?decision=scout%2Fask%7CC0REQ%3A7.1');
    expect(waitingCases(viewAs(t), 'sara@example.com')).toEqual({}); // not hers

    const { sub } = browser();
    Effect.runSync(t.hub.push.subscribe('admin@example.com', sub));
    const waiting: Record<string, Record<string, unknown>> = { ...cases };
    const pusher = pusherOf(() => ({ ...waiting }));
    await Effect.runPromise(pusher.check('admin@example.com')); // what waits already: no backlog
    waiting['scout/t9'] = { title: 'Scout needs your OK', body: 'Sara is waiting', url: '/' };
    await Effect.runPromise(pusher.check('admin@example.com'));
    await Effect.runPromise(pusher.check('admin@example.com')); // still waiting: not again
    expect(t.background.pushes.map((p) => [p.message['tag'], p.message['badge'], p.case])).toEqual([
      ['scout/t9', 3, 'scout/t9'],
    ]);
    expect(t.background.pushes[0]?.endpoint).toBe(sub.endpoint);
  });

  test('a restart sends nothing twice, and a case that began waiting while the hub was down goes out', async () => {
    const { sub } = browser();
    Effect.runSync(t.hub.push.subscribe('admin@example.com', sub));
    const waiting: Record<string, Record<string, unknown>> = { a: { title: 'A', body: 'a', url: '/' } };
    const first = pusherOf(() => ({ ...waiting }));
    await Effect.runPromise(first.check('admin@example.com')); // its first look: no backlog
    waiting['b'] = { title: 'B', body: 'b', url: '/' }; // began waiting while the hub is down
    const restarted = pusherOf(() => ({ ...waiting }));
    await Effect.runPromise(restarted.check('admin@example.com'));
    await Effect.runPromise(restarted.check('admin@example.com'));
    expect(t.background.pushes.map((p) => p.case)).toEqual(['b']);
  });

  test('a subscription the push service calls gone is dropped', async () => {
    const { sub } = browser();
    Effect.runSync(t.hub.push.subscribe('gone@example.com', sub));
    const gone = (() => Promise.resolve(new Response('', { status: 410 }))) as unknown as typeof fetch;
    const job = {
      person: 'gone@example.com',
      endpoint: sub.endpoint,
      case: 'c',
      message: { title: 't', body: '', url: '/' },
    };
    expect(await refusal(sendWebPush(senders(gone), job))).toContain('gone');
    expect(t.hub.push.subscriptions('gone@example.com')).toEqual([]);
    expect(await sendWebPush(senders(gone), job)).toBe('the device unsubscribed');
  });

  test('a push the service takes is sent; one it refuses is tried again', async () => {
    const { sub } = browser();
    Effect.runSync(t.hub.push.subscribe('admin@example.com', sub));
    const job = { person: 'admin@example.com', endpoint: sub.endpoint, case: 'c', message: { title: 't' } };
    const took = (() => Promise.resolve(new Response('', { status: 201 }))) as unknown as typeof fetch;
    expect(await sendWebPush(senders(took), job)).toBe('sent');
    const busy = (() => Promise.resolve(new Response('', { status: 503 }))) as unknown as typeof fetch;
    expect(await refusal(sendWebPush(senders(busy), job))).toContain('503');
    expect(t.hub.push.subscriptions('admin@example.com')).toHaveLength(1); // kept for the next try
  });
});

describe('Bark', () => {
  test('a ping goes to the phone and is logged once it went, or on its last try', async () => {
    t.hub.push.update('sara@example.com', { device_key: 'SaraKey' });
    const p = ping({ person: 'sara@example.com', title: 'Agents · lab', body: 'Done.' });
    expect(await sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: { attempts: 3 } })).toBe('sent');
    expect(t.up.barkPushes.at(-1)).toMatchObject({ device_key: 'SaraKey', title: 'Agents · lab', body: 'Done.' });
    expect(t.hub.push.history('sara@example.com').map((s) => s.ok)).toEqual([true]);
    t.up.barkAnswer = { status: 500, body: { code: 500, message: 'busy' } };
    expect(await refusal(sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: { attempts: 3 } }))).toContain(
      'busy',
    );
    expect(t.hub.push.history('sara@example.com')).toHaveLength(1); // a try that will be retried is not logged
    await refusal(sendBark(senders(t.up.fetch), p, { attemptsMade: 2, opts: { attempts: 3 } }));
    expect(t.hub.push.history('sara@example.com').map((s) => s.ok)).toEqual([false, true]);
  });

  test('nothing goes to a person without a linked phone', async () => {
    const p = ping({ person: 'nobody@example.com', title: 't', body: 'b' });
    expect(await refusal(sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: {} }))).toContain('no device key');
    expect(t.up.barkPushes).toEqual([]);
  });

  test('Bark saying no ends the push on its first try; a server error or no answer is tried again', async () => {
    t.hub.push.update('sara@example.com', { device_key: 'SaraKey' });
    const p = ping({ person: 'sara@example.com', title: 'Agents · lab', body: 'Done.' });
    const first = { attemptsMade: 0, opts: { attempts: 5 } };
    const thrown = async (fetcher: typeof fetch): Promise<unknown> => {
      try {
        await sendBark(senders(fetcher), p, first);
      } catch (error) {
        return error;
      }
      throw new Error('it was not refused');
    };
    t.up.barkAnswer = {
      status: 400,
      body: { code: 400, message: 'failed to get [SaraKey] device token from database' },
    };
    const bad = await thrown(t.up.fetch);
    expect(bad).toBeInstanceOf(UnrecoverableError);
    expect(t.hub.push.history('sara@example.com').map((s) => s.ok)).toEqual([false]); // its last try: logged
    expect(t.hub.push.settings('sara@example.com').reregister).toBeNull(); // a bad key is no missing token
    t.up.barkAnswer = { status: 503, body: { code: 503, message: 'busy' } };
    const busy = await thrown(t.up.fetch);
    expect([busy instanceof Error, busy instanceof UnrecoverableError]).toEqual([true, false]);
    const offline = (() => Promise.reject(new TypeError('connection refused'))) as unknown as typeof fetch;
    const gone = await thrown(offline);
    expect([gone instanceof Error, gone instanceof UnrecoverableError]).toEqual([true, false]);
    expect(t.hub.push.history('sara@example.com')).toHaveLength(1); // tries that will be retried are not logged
  });

  test('a phone Bark has no push token for is marked once, and later pushes are skipped', async () => {
    t.hub.push.update('sara@example.com', { device_key: 'NoTokenKey' });
    const p = ping({ person: 'sara@example.com', title: 'Agents · lab', body: 'Done.' });
    const failed = await refusal(sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: { attempts: 5 } }));
    expect(failed).toBe('failed to get device token: device token invalid');
    const mark = t.hub.push.settings('sara@example.com').reregister;
    expect(mark?.reason).toBe('failed to get device token: device token invalid');
    expect(mark?.at).toBeGreaterThan(0);
    const skipped = await sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: { attempts: 5 } });
    expect(skipped).toStartWith('skipped');
    expect(t.up.barkPushes).toHaveLength(1); // the skipped one never reached Bark
    expect(t.hub.push.history('sara@example.com')).toHaveLength(1);
  });

  test('the next push that goes clears the mark', async () => {
    t.hub.push.update('sara@example.com', { device_key: 'NoTokenKey' });
    const p = ping({ person: 'sara@example.com', title: 'Agents · lab', body: 'Done.' });
    await refusal(sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: { attempts: 5 } }));
    // she allows notifications and adds the server again: Bark now has a token for her key
    t.up.barkTokenless.delete('NoTokenKey');
    expect(await t.hub.bark.check('NoTokenKey')).toBe('unknown');
    t.up.barkKeys.add('NoTokenKey');
    expect(await t.hub.bark.check('NoTokenKey')).toBe('ok');
    const [ok] = await sendNow(senders(t.up.fetch), p);
    expect(ok).toBe(true);
    expect(t.hub.push.settings('sara@example.com').reregister).toBeNull();
    expect(await sendBark(senders(t.up.fetch), p, { attemptsMade: 0, opts: { attempts: 5 } })).toBe('sent');
  });
});

describe('an iPhone Bark has no push token for', () => {
  const marked = { at: 1_000_000, reason: 'failed to get device token: device token invalid' };
  const ROW = 'iPhone pushes on hold';
  const needs = async (email: string): Promise<{ title: string; to: string | null; count: number }[]> =>
    ((await overview(viewAs(t, email))) as { needs: { title: string; to: string | null; count: number }[] }).needs;

  test('the key check tells a key without a token from an unknown one', async () => {
    t.up.barkKeys.add('SaraKey');
    expect(await t.hub.bark.check('SaraKey')).toBe('ok');
    expect(await t.hub.bark.check('NoTokenKey')).toBe('no-token');
    expect(await t.hub.bark.check('made-up')).toBe('unknown');
  });

  test('its settings and one Needs-you row say so, for its owner alone, while it lasts', async () => {
    t.hub.push.update('sara@example.com', { device_key: 'NoTokenKey', reregister: marked });
    const page = (await get(t, '/api/notifications', SARA)).json as { settings: { reregister: unknown } };
    expect(page.settings.reregister).toEqual(marked);
    const rows = (await needs('sara@example.com')).filter((n) => n.title === ROW);
    expect(rows.map((n) => [n.to, n.count])).toEqual([['/notifications', 1]]);
    expect((await needs('admin@example.com')).map((n) => n.title)).not.toContain(ROW);
    t.hub.push.update('sara@example.com', { reregister: null });
    expect((await needs('sara@example.com')).map((n) => n.title)).not.toContain(ROW);
  });

  test('a test push from the settings still tries, and clears the mark once it goes', async () => {
    t.hub.push.update('sara@example.com', { device_key: 'NoTokenKey', reregister: marked });
    expect(String(said(await post(t, '/api/notify/test', {}, SARA)))).toContain('device token invalid');
    expect(t.up.barkPushes).toHaveLength(1);
    t.up.barkTokenless.delete('NoTokenKey');
    expect(said(await post(t, '/api/notify/test', {}, SARA))).toBe('Test sent.');
    expect(t.hub.push.settings('sara@example.com').reregister).toBeNull();
  });

  test('saving the key again clears the mark, or links and marks a key Bark has no token for', async () => {
    const linked = await post(t, '/api/notify/key', { deviceKey: 'NoTokenKey' }, SARA);
    expect(String(said(linked))).toContain('no push token');
    expect(t.up.barkPushes).toEqual([]); // no test push to a phone that can't get one
    const s = t.hub.push.settings('sara@example.com');
    expect([s.device_key, s.reregister?.reason]).toEqual(['NoTokenKey', 'device token invalid']);
    t.up.barkTokenless.delete('NoTokenKey');
    t.up.barkKeys.add('NoTokenKey');
    expect(said(await post(t, '/api/notify/key', { deviceKey: 'NoTokenKey' }, SARA))).toBe(
      'iPhone linked. A test push is on its way.',
    );
    expect(t.hub.push.settings('sara@example.com').reregister).toBeNull();
    t.hub.push.update('sara@example.com', { reregister: marked });
    await post(t, '/api/notify/unlink', {}, SARA);
    expect(t.hub.push.settings('sara@example.com').reregister).toBeNull();
  });
});
