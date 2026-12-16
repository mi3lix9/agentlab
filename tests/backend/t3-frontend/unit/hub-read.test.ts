// The overlay's reads of the hub, answered by the frontend server (/agentlab/nav, /agentlab/thread): over a real hub
// listener and the desktop's own signed handshake, in each way the frontend is reached. Never more open than the hub.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit, Scope } from 'effect';
import type { FastifyInstance } from 'fastify';
import { hubReadOf } from '#backend/src/entry/t3-frontend.ts';
import { T3FrontendService, type HubRead } from '#backend/src/features/t3-frontend/index.ts';
import { proved, testHub, useMode, type TestHub } from '#tests/backend/support/hub/harness.ts';
import { challenge, HEADER, PROOF, signedFile } from '#tests/backend/support/t3-frontend/desktop.ts';

const ADMIN = proved('admin@example.com', '1', 'admin');
const SARA = proved('sara@example.com', '0', 'sara');
const OWNER = 'sara@example.com'; // the published port's one person
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

const root = mkdtempSync(join(tmpdir(), 't3-hub-read-'));
const closers: (() => Promise<unknown>)[] = [];

beforeAll(() => {
  const build = join(root, 'builds', 'one');
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, 'index.html'), '<!doctype html><title>T3</title>');
});

afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

// a Fastify app on a port of its own; its origin
async function listening(app: FastifyInstance): Promise<string> {
  await app.listen({ port: 0, host: '127.0.0.1' });
  closers.push(() => app.close());
  return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}

// the frontend server in front of a hub, on a port of its own; its origin
async function frontendFor(hubRead: HubRead | undefined): Promise<string> {
  const frontend = await Effect.runPromise(
    T3FrontendService.make({
      root,
      keyFile: join(root, 'secrets', 'key.pem'),
      hub: () => 'http://hub.example:7190',
      version: () => '2026.1.1',
      hubRead,
    }),
  );
  const scope = Effect.runSync(Scope.make());
  closers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const port = await Effect.runPromise(frontend.serve(0, '127.0.0.1').pipe(Scope.provide(scope)));
  return `http://127.0.0.1:${port}`;
}

const seen = (t: TestHub): void => {
  t.up.threadIssues.set('admin:t-1', { identifier: 'ENG-7', title: 'Make the card' });
};

// what the hub itself answers on a path, to the same headers
async function direct(hub: string, path: string, headers: Record<string, string> = {}) {
  const response = await fetch(`${hub}${path}`, { headers });
  return { status: response.status, text: await response.text() };
}

describe('through the edge: the gate’s identity goes on to the hub, which checks its proof', () => {
  let hub = '';
  let origin = '';
  const start = async (): Promise<void> => {
    const t = testHub();
    useMode(t, 'cloudflare-access');
    seen(t);
    hub = await listening(t.app);
    origin = await frontendFor({ url: hub, identity: 'forward' });
  };

  test('/agentlab/nav is the hub’s /api/nav, signed as the desktop checks it, never cached', async () => {
    await start();
    const { response, bytes, verified } = await signedFile(origin, '/agentlab/nav', ADMIN);
    const hubs = await direct(hub, '/api/nav', ADMIN);
    expect([response.status, verified]).toEqual([200, true]);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(decode(bytes)).toBe(hubs.text);
    expect(JSON.parse(hubs.text)).toHaveProperty('attention');
  });

  test('/agentlab/thread is the hub’s /api/t3/thread, with the query signed too', async () => {
    await start();
    const path = '/agentlab/thread?thread=t-1';
    const { response, bytes, verified } = await signedFile(origin, path, ADMIN);
    expect([response.status, verified]).toEqual([200, true]);
    expect(decode(bytes)).toBe((await direct(hub, '/api/t3/thread?thread=t-1', ADMIN)).text);
    expect(JSON.parse(decode(bytes))).toEqual({
      docket: { key: 'ENG-7', title: 'Make the card', path: '/docket/ENG-7' },
    });
  });

  test('nobody signed in is refused as the hub refuses, and the refusal is signed', async () => {
    await start();
    for (const path of ['/agentlab/nav', '/agentlab/thread?thread=t-1']) {
      const { response, verified } = await signedFile(origin, path);
      expect([path, response.status, verified]).toEqual([path, 403, true]);
    }
    expect((await direct(hub, '/api/nav')).status).toBe(403);
  });

  test('an identity without the gate’s proof, or with another person’s, is refused', async () => {
    await start();
    const forged = { 'x-agentlab-user': 'admin@example.com', 'x-agentlab-admin': '1', 'x-agentlab-proof': 'nope' };
    const borrowed = { ...ADMIN, 'x-agentlab-proof': SARA['x-agentlab-proof'] ?? '' };
    for (const headers of [forged, borrowed]) {
      const asked = await signedFile(origin, '/agentlab/nav', headers);
      expect([asked.response.status, asked.verified]).toEqual([403, true]);
    }
  });

  test('a person sees what the hub would show them: another’s chat is not found', async () => {
    await start();
    const sara = await signedFile(origin, '/agentlab/thread?thread=t-1', SARA);
    expect([sara.response.status, sara.verified]).toEqual([404, true]);
    expect((await direct(hub, '/api/t3/thread?thread=t-1', SARA)).status).toBe(404);
  });
});

describe('on a published port: the hub’s published listener, and no identity forwarded', () => {
  let hub = '';
  let origin = '';
  const start = async (): Promise<void> => {
    const t = testHub({ HUB_PUBLISHED_OWNER: OWNER });
    useMode(t, 'cloudflare-access');
    seen(t);
    hub = await listening(t.hub.hub.server({ published: true }));
    origin = await frontendFor({ url: hub, identity: 'none' });
  };

  test('answers as the port’s one person, signed, as the published listener itself does', async () => {
    await start();
    const { response, bytes, verified } = await signedFile(origin, '/agentlab/nav');
    expect([response.status, verified]).toEqual([200, true]);
    expect(decode(bytes)).toBe((await direct(hub, '/api/nav')).text);
  });

  test('an identity on the request is never passed on: the caller is the port’s person, whoever they claim to be', async () => {
    await start();
    const path = '/agentlab/thread?thread=t-1';
    // the hub would take the admin's proof at its word…
    expect((await direct(hub, '/api/t3/thread?thread=t-1', ADMIN)).status).toBe(200);
    // …but the frontend does not carry it, so the port's person (whose chat it is not) gets what they would get
    const { response, verified } = await signedFile(origin, path, ADMIN);
    expect([response.status, verified]).toEqual([404, true]);
    expect((await direct(hub, '/api/t3/thread?thread=t-1')).status).toBe(404);
  });
});

describe('what the hub cannot give', () => {
  test('a hub that is not there is a signed 502, one too slow a signed 504, and not configured a signed 404', async () => {
    const slow = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Promise<Response>(() => {}) });
    closers.push(() => slow.stop(true));
    const gone = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('x') });
    const goneUrl = `http://127.0.0.1:${gone.port}`;
    await gone.stop(true);
    const cases: [string, HubRead | undefined, number][] = [
      ['gone', { url: goneUrl, identity: 'none' }, 502],
      ['slow', { url: `http://127.0.0.1:${slow.port}`, identity: 'none', timeoutMs: 100 }, 504],
      ['none', undefined, 404],
    ];
    for (const [name, read, status] of cases) {
      const asked = await signedFile(await frontendFor(read), '/agentlab/nav');
      expect([name, asked.response.status, asked.verified]).toEqual([name, status, true]);
      expect(asked.response.headers.get('cache-control')).toBe('no-store');
    }
  });

  test('a chat id that is missing or too long is not found without asking the hub', async () => {
    let asks = 0;
    const counting = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => {
        asks++;
        return Response.json({});
      },
    });
    closers.push(() => counting.stop(true));
    const origin = await frontendFor({ url: `http://127.0.0.1:${counting.port}`, identity: 'none' });
    for (const path of ['/agentlab/thread', '/agentlab/thread?thread=', `/agentlab/thread?thread=${'x'.repeat(300)}`]) {
      const asked = await signedFile(origin, path);
      expect([path.slice(0, 40), asked.response.status, asked.verified]).toEqual([path.slice(0, 40), 404, true]);
    }
    expect(asks).toBe(0);
  });

  test('only what is asked is forwarded: the hub gets one GET of a fixed path, with the chat id alone', async () => {
    const asked: string[] = [];
    const recording = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request) => {
        asked.push(`${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`);
        return Response.json({});
      },
    });
    closers.push(() => recording.stop(true));
    const origin = await frontendFor({ url: `http://127.0.0.1:${recording.port}`, identity: 'none' });
    await signedFile(origin, '/agentlab/thread?thread=a%20b&path=/api/secrets&x=1');
    await signedFile(origin, '/agentlab/nav?path=/api/secrets');
    expect(asked).toEqual(['GET /api/t3/thread?thread=a%20b', 'GET /api/nav']);
  });

  test('an unsigned request (a browser, no challenge) is answered the same way, still never cached', async () => {
    const t = testHub({ HUB_PUBLISHED_OWNER: OWNER });
    const hub = await listening(t.hub.hub.server({ published: true }));
    const origin = await frontendFor({ url: hub, identity: 'none' });
    const response = await fetch(`${origin}/agentlab/nav`);
    expect([response.status, response.headers.get('cache-control'), response.headers.get(PROOF)]).toEqual([
      200,
      'no-store',
      null,
    ]);
    const post = await fetch(`${origin}/agentlab/nav`, { method: 'POST', headers: { [HEADER]: challenge() } });
    expect(post.status).toBe(404);
  });
});

describe('the render’s environment', () => {
  test('names the hub and whose footing the reads are made on, and nothing else gives a read', () => {
    expect(hubReadOf({ T3_FRONTEND_HUB: 'http://hub:8080', T3_FRONTEND_HUB_IDENTITY: 'forward' })).toEqual({
      url: 'http://hub:8080',
      identity: 'forward',
    });
    expect(hubReadOf({ T3_FRONTEND_HUB: 'http://10.207.254.2:8082/', T3_FRONTEND_HUB_IDENTITY: 'none' })).toEqual({
      url: 'http://10.207.254.2:8082',
      identity: 'none',
    });
    for (const env of [{}, { T3_FRONTEND_HUB: 'http://hub:8080' }, { T3_FRONTEND_HUB_IDENTITY: 'none' }]) {
      expect(hubReadOf(env)).toBeUndefined();
    }
    expect(hubReadOf({ T3_FRONTEND_HUB: 'http://hub:8080', T3_FRONTEND_HUB_IDENTITY: 'any' })).toBeUndefined();
  });
});
