// The hub as the T3 desktop's custom frontend uses it: framed only in embed mode and only by the desktop's origin, read
// cross-origin without writes, the chat lookup, and the "Use in T3 desktop" card.
import { beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { COMPANION } from '#tests/backend/support/hub/fixtures.ts';
import { emptyCompanionDb } from '#tests/backend/support/hub/companion-db.ts';
import { schema } from '#backend/src/features/tasks/index.ts';
import { get, post, proved, testHub, useMode, type TestHub } from '#tests/backend/support/hub/harness.ts';

const APP = 't3code://app';
const ADMIN = proved('admin@example.com', '1', 'admin');
const SARA = proved('sara@example.com', '0', 'sara');

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

describe('who may frame the hub', () => {
  test('nobody, on an ordinary page', async () => {
    const page = await get(t, '/');
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['content-security-policy']).toBeUndefined();
  });

  test('the desktop’s origin, on a page asked for with ?embed=t3', async () => {
    const page = await get(t, '/docket?embed=t3');
    expect(page.headers['content-security-policy']).toBe('frame-ancestors t3code://app');
    expect(page.headers['x-frame-options']).toBeUndefined();
  });

  test('and on a page loaded into a frame (a reload of an embedded page)', async () => {
    const page = await get(t, '/docket', { 'sec-fetch-dest': 'iframe' });
    expect(page.headers['content-security-policy']).toBe('frame-ancestors t3code://app');
    const other = await get(t, '/docket?embed=other');
    expect(other.headers['x-frame-options']).toBe('DENY');
  });

  test('every answer keeps its other headers', async () => {
    const page = await get(t, '/api/nav?embed=t3');
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['cache-control']).toBe('no-store');
  });
});

describe('what every answer tells the browser', () => {
  test('another site gets this one’s origin and no path', async () => {
    for (const path of ['/', '/api/nav', '/assets/missing.js']) {
      expect([path, (await get(t, path)).headers['referrer-policy']]).toEqual([
        path,
        'strict-origin-when-cross-origin',
      ]);
    }
  });

  test('HSTS only where the browser came in over https', async () => {
    const secure = await get(t, '/', { 'x-forwarded-proto': 'https' });
    expect(secure.headers['strict-transport-security']).toBe('max-age=15552000');
    const listed = await get(t, '/', { 'x-forwarded-proto': 'HTTPS, http' });
    expect(listed.headers['strict-transport-security']).toBe('max-age=15552000');
    for (const proto of [{ 'x-forwarded-proto': 'http' }, {}]) {
      expect((await get(t, '/', proto)).headers['strict-transport-security']).toBeUndefined();
    }
  });
});

describe('reading the hub from the desktop’s origin', () => {
  test('a readable answer allows it, without credentials and for reading only', async () => {
    for (const path of ['/api/overview', '/api/nav', '/api/t3/thread?thread=x']) {
      const answer = await get(t, path, { origin: APP });
      expect([path, answer.headers['access-control-allow-origin']]).toEqual([path, APP]);
      expect(answer.headers['access-control-allow-credentials']).toBeUndefined();
      expect(answer.headers['access-control-allow-methods']).toBe('GET');
      expect(String(answer.headers['vary'])).toContain('Origin');
    }
  });

  test('another origin, or no origin, gets no allowance', async () => {
    for (const origin of ['https://evil.example', 't3code://other', 'http://t3code://app', '']) {
      const answer = await get(t, '/api/nav', origin ? { origin } : {});
      expect([origin, answer.headers['access-control-allow-origin']]).toEqual([origin, undefined]);
    }
  });

  test('an answer that is not on the list gets none, whoever asks', async () => {
    for (const path of ['/api/agents', '/api/secrets', '/api/manage', '/api/t3-frontend']) {
      const answer = await get(t, path, { origin: APP });
      expect([path, answer.headers['access-control-allow-origin']]).toEqual([path, undefined]);
    }
  });

  test('a write never gets it', async () => {
    const answer = await post(t, '/api/display/presenting', { on: true }, { origin: APP });
    expect(answer.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('a preflight for a read is answered; any other is as a route that is not there', async () => {
    const preflight = (url: string, origin: string, method = 'GET') =>
      t.app.inject({
        method: 'OPTIONS',
        url,
        headers: {
          host: 'hub.example.com',
          origin,
          'access-control-request-method': method,
        },
      });
    const ok = await preflight('/api/overview', APP);
    expect([
      ok.statusCode,
      ok.headers['access-control-allow-origin'],
      ok.headers['access-control-allow-methods'],
    ]).toEqual([204, APP, 'GET']);
    const bad = [
      await preflight('/api/overview', 'https://evil.example'),
      await preflight('/api/agents', APP),
      await preflight('/api/display/presenting', APP, 'POST'),
    ];
    expect(bad.map((r) => [r.statusCode, r.headers['access-control-allow-origin']])).toEqual([
      [404, undefined],
      [404, undefined],
      [404, undefined],
    ]);
  });

  test('a preflight that asks to reach a private network is told it may, only where the read is allowed', async () => {
    const preflight = (url: string, origin: string, privateNetwork: string | null) =>
      t.app.inject({
        method: 'OPTIONS',
        url,
        headers: {
          host: 'hub.example.com',
          origin,
          'access-control-request-method': 'GET',
          ...(privateNetwork === null ? {} : { 'access-control-request-private-network': privateNetwork }),
        },
      });
    const allowed = await preflight('/api/nav', APP, 'true');
    expect([allowed.statusCode, allowed.headers['access-control-allow-private-network']]).toEqual([204, 'true']);
    expect((await preflight('/api/nav', APP, null)).headers['access-control-allow-private-network']).toBeUndefined();
    for (const [path, origin] of [
      ['/api/agents', APP],
      ['/api/nav', 'https://evil.example'],
    ] as const) {
      const refused = await preflight(path, origin, 'true');
      expect([path, refused.statusCode, refused.headers['access-control-allow-private-network']]).toEqual([
        path,
        404,
        undefined,
      ]);
    }
  });

  test('sign-in is never widened: a signed-out request is refused with the allowance missing', async () => {
    useMode(t, 'cloudflare-access');
    const refused = await get(t, '/api/overview', { origin: APP });
    expect(refused.status).toBe(403);
    const signed = await get(t, '/api/overview', { origin: APP, ...ADMIN });
    expect([signed.status, signed.headers['access-control-allow-origin']]).toEqual([200, APP]);
  });
});

describe('on a published port (plain http, no gate)', () => {
  test('the desktop’s origin may frame in embed mode and read, as on the gate’s entry', async () => {
    const hub = testHub({ HUB_PUBLISHED_OWNER: 'sara@example.com' });
    const published = { ...hub, app: hub.hub.hub.server({ published: true }) };
    const page = await get(published, '/docket?embed=t3');
    expect(page.headers['content-security-policy']).toBe('frame-ancestors t3code://app');
    const read = await get(published, '/api/overview', { origin: APP });
    expect([read.status, read.headers['access-control-allow-origin']]).toEqual([200, APP]);
    expect(read.headers['access-control-allow-credentials']).toBeUndefined();
  });

  test('nothing widens: another origin and a write get no allowance, and sign-in is still the port’s one owner', async () => {
    const hub = testHub({ HUB_PUBLISHED_OWNER: 'sara@example.com' });
    const published = { ...hub, app: hub.hub.hub.server({ published: true }) };
    const other = await get(published, '/api/overview', {
      origin: 'http://evil.example',
    });
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
    const write = await post(published, '/api/display/presenting', { on: true }, { origin: APP });
    expect(write.headers['access-control-allow-origin']).toBeUndefined();
    const nobody = testHub();
    useMode(nobody, 'tailscale');
    const refused = await get({ ...nobody, app: nobody.hub.hub.server({ published: true }) }, '/api/overview');
    expect(refused.status).toBe(403);
  });
});

describe('a chat’s issue', () => {
  test('names the Docket issue the chat’s run works on', async () => {
    t.up.threadIssues.set('admin:t-1', {
      identifier: 'ENG-7',
      title: 'Make the card',
    });
    const answer = await get(t, '/api/t3/thread?thread=t-1');
    expect([answer.status, answer.json]).toEqual([
      200,
      {
        docket: { key: 'ENG-7', title: 'Make the card', path: '/docket/ENG-7' },
      },
    ]);
  });

  test('names the companion task a chat belongs to', async () => {
    const made = emptyCompanionDb(join(t.env.companions, COMPANION, 'companion.db'));
    try {
      made.db
        .insert(schema.tasks)
        .values({
          id: 'C0X:1.5',
          title: 'Answer Sam',
          kind: 'task',
          status: 'done',
          party: 'owner',
          phase: 'answered',
          threadId: 't-2',
          updatedMs: 1,
          createdMs: 1,
        })
        .run();
    } finally {
      made.close();
    }
    const answer = await get(t, '/api/t3/thread?thread=t-2');
    expect([answer.status, answer.json]).toEqual([
      200,
      { task: { title: 'Answer Sam', path: '/companions/scout/work' } },
    ]);
  });

  test('a chat nobody here knows, or no chat, is not found', async () => {
    expect((await get(t, '/api/t3/thread?thread=nope')).status).toBe(404);
    expect((await get(t, '/api/t3/thread')).status).toBe(404);
    expect((await get(t, `/api/t3/thread?thread=${'x'.repeat(300)}`)).status).toBe(404);
  });

  test('is never named to someone whose agent it is not', async () => {
    t.up.threadIssues.set('admin:t-1', {
      identifier: 'ENG-7',
      title: 'Make the card',
    });
    useMode(t, 'cloudflare-access');
    expect((await get(t, '/api/t3/thread?thread=t-1', SARA)).status).toBe(404);
    const owner = await get(t, '/api/t3/thread?thread=t-1', ADMIN);
    expect([owner.status, (owner.json as { docket: { key: string } }).docket.key]).toEqual([200, 'ENG-7']);
  });
});

describe('the Use in T3 desktop card', () => {
  test('is what the host says of the build, with Rebuild for an admin', async () => {
    useMode(t, 'cloudflare-access');
    const card = await get(t, '/api/t3-frontend', ADMIN);
    expect(card.status).toBe(200);
    expect(card.json).toMatchObject({
      state: 'ready',
      url: 'http://hub.example.com:7193',
      fingerprint: 'a1b2 c3d4 e5f6 0718 293a 4b5c',
      t3: '0.1.16',
      canRebuild: true,
    });
  });

  test('is hidden where the cluster does not serve it, and from a host that does not answer', async () => {
    t.up.t3Frontend = { ...t.up.t3Frontend, state: 'off', url: '' };
    expect(((await get(t, '/api/t3-frontend')).json as { state: string }).state).toBe('off');
    t.up.down.add('host-api');
    expect(((await get(t, '/api/t3-frontend')).json as { state: string }).state).toBe('off');
  });

  test('Rebuild asks the host for a build, for an admin only', async () => {
    useMode(t, 'cloudflare-access');
    const refused = await post(t, '/api/t3-frontend/build', {}, SARA);
    expect(refused.status).not.toBe(200);
    expect(t.up.hostAsked.filter((a) => a.path.includes('t3-frontend'))).toEqual([]);
    const done = await post(t, '/api/t3-frontend/build', {}, ADMIN);
    expect([done.status, (done.json as { ok: boolean }).ok]).toEqual([200, true]);
    expect(t.up.hostAsked.filter((a) => a.path.includes('t3-frontend'))).toEqual([
      { path: '/api/host/t3-frontend/build', body: {} },
    ]);
  });
});
