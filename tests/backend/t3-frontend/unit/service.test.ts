// The frontend server as the T3 desktop uses it: a real listener, asked with the desktop's challenge header, and its
// answers checked the way the desktop's FrontendServer.ts checks them (node:crypto, ML-DSA-44).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { Effect, Exit, Scope } from 'effect';
import { T3FrontendService, type Frontend } from '#backend/src/features/t3-frontend/index.ts';
import * as desktop from '#tests/backend/support/t3-frontend/desktop.ts';

const { challenge, HEADER, PROOF, verifiedWatch } = desktop;

const root = mkdtempSync(join(tmpdir(), 't3-frontend-'));
const scope = Effect.runSync(Scope.make());
let frontend: Frontend;
let origin = '';

const signedFile = (path: string) => desktop.signedFile(origin, path);

beforeAll(async () => {
  const build = join(root, 'builds', 'one');
  mkdirSync(join(build, 'assets'), { recursive: true });
  writeFileSync(join(build, 'index.html'), '<!doctype html><title>T3</title><script src="./assets/app.js"></script>');
  writeFileSync(join(build, 'assets', 'app.js'), 'console.log("hi");');
  writeFileSync(join(build, 'assets', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  symlinkSync(join('builds', 'one'), join(root, 'current'));
  writeFileSync(join(root, 'secret.txt'), 'not for the desktop');
  frontend = await Effect.runPromise(
    T3FrontendService.make({
      root,
      keyFile: join(root, 'secrets', 'key.pem'),
      hub: () => 'https://hub.example:8443',
      version: () => '2026.1.1',
      heartbeatMs: 20,
    }),
  );
  const port = await Effect.runPromise(frontend.serve(0, '127.0.0.1').pipe(Scope.provide(scope)));
  origin = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  rmSync(root, { recursive: true, force: true });
});

describe('the watch', () => {
  test('proves its key and instance for the desktop’s challenge, and keeps the stream alive', async () => {
    const asked = challenge();
    const response = await fetch(`${origin}/@t3code/desktop-frontend`, { headers: { [HEADER]: asked } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const identity = verifiedWatch(response.headers, asked);
    expect(identity?.publicKey).toBe(frontend.identity.publicKey);
    const body = response.body;
    if (!body) throw new Error('the watch has no stream');
    const decoder = new TextDecoder();
    let seen = '';
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      seen += decoder.decode(chunk, { stream: true });
      if (seen.split(': ping').length >= 3) break; // leaving the loop cancels the stream
    }
    expect(seen).toContain(': connected');
    expect(seen.split(': ping').length).toBeGreaterThanOrEqual(3);
  });

  test('is taken off the idle timer; a plain request is not', () => {
    const calls: [string, number][] = [];
    const server = {
      timeout: (request: Request, seconds: number) => calls.push([new URL(request.url).pathname, seconds]),
    };
    void frontend.handle(
      new Request('http://t3/@t3code/desktop-frontend', { headers: { [HEADER]: challenge() } }),
      server,
    );
    void frontend.handle(new Request('http://t3/assets/app.js', { headers: { [HEADER]: challenge() } }), server);
    void frontend.handle(new Request('http://t3/@t3code/desktop-frontend'), server); // no challenge: not a watch
    expect(calls).toEqual([['/@t3code/desktop-frontend', 0]]);
  });

  // Bun checks idle connections about every 4 s whatever idleTimeout is, and bytes sent do not reset it: 4.5 s is the least
  // that shows a watch closed, so this test needs more than the default 5 s.
  test('stays open on a real listener past the idle timeout, heartbeats or not', async () => {
    const own = Effect.runSync(Scope.make());
    try {
      const slow = await Effect.runPromise(
        T3FrontendService.make({
          root,
          keyFile: join(root, 'secrets', 'key.pem'),
          hub: () => 'https://hub.example:8443',
          version: () => '2026.1.1',
          heartbeatMs: 300,
          idleTimeoutS: 1,
        }),
      );
      const port = await Effect.runPromise(slow.serve(0, '127.0.0.1').pipe(Scope.provide(own)));
      const response = await fetch(`http://127.0.0.1:${port}/@t3code/desktop-frontend`, {
        headers: { [HEADER]: challenge() },
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error('the watch has no stream');
      const decoder = new TextDecoder();
      let seen = '';
      let closed = false;
      const reading = (async () => {
        for (;;) {
          const result = (await reader.read()) as { done: boolean; value?: Uint8Array };
          if (result.done || !result.value) break;
          seen += decoder.decode(result.value, { stream: true });
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          closed = true;
        });
      await Bun.sleep(4500);
      expect(closed).toBe(false);
      expect(seen.split(': ping').length - 1).toBeGreaterThanOrEqual(10);
      await reader.cancel();
      await reading;
    } finally {
      await Effect.runPromise(Scope.close(own, Exit.void));
    }
  }, 10_000);

  test('is not given without a valid challenge', async () => {
    for (const headers of [{}, { [HEADER]: 'nothex' }, { [HEADER]: 'A'.repeat(32) }]) {
      const response = await fetch(`${origin}/@t3code/desktop-frontend`, { headers });
      expect(response.status).toBe(404);
      expect(response.headers.get(PROOF)).toBeNull();
    }
  });

  test('the fingerprint is the desktop’s: 24 hex digits of the key text’s SHA-256, in fours', () => {
    const digest = createHash('sha256').update(frontend.identity.publicKey).digest('hex');
    expect(frontend.identity.fingerprint).toBe(digest.slice(0, 24).replace(/.{4}(?=.)/g, '$& '));
    expect(frontend.identity.fingerprint).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){5}$/);
  });
});

describe('a signed file', () => {
  test('the page: its bytes, type and path are what the signature covers', async () => {
    const { response, bytes, verified } = await signedFile('/');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(new TextDecoder().decode(bytes)).toContain('<title>T3</title>');
    expect(verified).toBe(true);
  });

  test('an asset, with its own type', async () => {
    const js = await signedFile('/assets/app.js');
    expect([js.response.status, js.response.headers.get('content-type'), js.verified]).toEqual([
      200,
      'text/javascript; charset=utf-8',
      true,
    ]);
    const svg = await signedFile('/assets/logo.svg');
    expect([svg.response.status, svg.response.headers.get('content-type'), svg.verified]).toEqual([
      200,
      'image/svg+xml',
      true,
    ]);
  });

  test('the query is part of what is signed', async () => {
    const { response, verified } = await signedFile('/assets/app.js?v=3');
    expect([response.status, verified]).toEqual([200, true]);
  });

  test('any other path is the page (the app routes by itself); a missing asset is a signed 404', async () => {
    const page = await signedFile('/threads/abc');
    expect([page.response.status, page.verified, new TextDecoder().decode(page.bytes)]).toEqual([
      200,
      true,
      '<!doctype html><title>T3</title><script src="./assets/app.js"></script>',
    ]);
    const missing = await signedFile('/assets/nope.js');
    expect([missing.response.status, missing.verified]).toEqual([404, true]);
  });

  test('a path that climbs out of the build is not served', async () => {
    const { response, bytes } = await signedFile('/..%2f..%2fsecret.txt');
    expect(new TextDecoder().decode(bytes)).not.toContain('not for the desktop');
    expect(response.status).not.toBe(500);
  });

  test('a signature for one answer is no signature for another challenge', async () => {
    const first = await fetch(`${origin}/assets/app.js`, { headers: { [HEADER]: challenge() } });
    const proof = first.headers.get(PROOF) ?? '';
    await first.arrayBuffer();
    const watch = await fetch(`${origin}/@t3code/desktop-frontend`, { headers: { [HEADER]: challenge() } });
    await watch.body?.cancel();
    expect(proof.length).toBeGreaterThan(100);
    const other = await fetch(`${origin}/assets/app.js`, { headers: { [HEADER]: challenge() } });
    expect(other.headers.get(PROOF)).not.toBe(proof);
    await other.arrayBuffer();
  });
});

describe('what it does not serve', () => {
  test('the T3 server’s paths are 404, unsigned', async () => {
    for (const path of ['/api', '/api/orchestration', '/oauth/callback', '/.well-known/x', '/ws', '/mcp/tools']) {
      const response = await fetch(`${origin}${path}`, { headers: { [HEADER]: challenge() } });
      expect([path, response.status, response.headers.get(PROOF)]).toEqual([path, 404, null]);
    }
  });

  test('only GET', async () => {
    const response = await fetch(`${origin}/`, { method: 'POST', headers: { [HEADER]: challenge() } });
    expect([response.status, response.headers.get(PROOF)]).toEqual([404, null]);
  });

  test('a build that is not there yet is a signed 503, never an empty page', async () => {
    const empty = mkdtempSync(join(tmpdir(), 't3-frontend-empty-'));
    try {
      const bare = await Effect.runPromise(
        T3FrontendService.make({ root: empty, keyFile: join(empty, 'key.pem'), hub: () => '', version: () => '' }),
      );
      const response = await bare.respond(new Request('http://t3/', { headers: { [HEADER]: challenge() } }));
      expect(response.status).toBe(503);
      expect(await response.text()).toContain('not built yet');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('/agentlab.json', () => {
  test('says where the hub is and which release serves the build, signed', async () => {
    const { response, bytes, verified } = await signedFile('/agentlab.json');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
      hub: 'https://hub.example:8443',
      version: '2026.1.1',
    });
    expect(verified).toBe(true);
  });

  test('answers a plain request too (no challenge, no signature)', async () => {
    const response = await fetch(`${origin}/agentlab.json`);
    expect(response.status).toBe(200);
    expect(response.headers.get(PROOF)).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-cache');
  });
});

describe('the key', () => {
  test('is made once, readable by this server alone, and gives the same fingerprint on every start', async () => {
    const file = join(root, 'secrets', 'key.pem');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const again = await Effect.runPromise(
      T3FrontendService.make({ root, keyFile: file, hub: () => '', version: () => '' }),
    );
    expect(again.identity.fingerprint).toBe(frontend.identity.fingerprint);
    expect(again.identity.publicKey).toBe(frontend.identity.publicKey);
  });

  test('a key file that is not one stops the start, naming the file', async () => {
    const bad = join(root, 'bad.pem');
    writeFileSync(bad, 'not a key');
    const exit = await Effect.runPromiseExit(
      T3FrontendService.make({ root, keyFile: bad, hub: () => '', version: () => '' }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain('bad.pem');
  });
});

describe('a compressed file', () => {
  const text = `console.log(${JSON.stringify('big '.repeat(2000))});`;
  const asked = async (accept: string, path = '/assets/big.js') => {
    const challenged = challenge();
    const response = await fetch(origin + path, {
      headers: { [HEADER]: challenged, 'accept-encoding': accept },
      decompress: false,
    });
    return { challenged, response, wire: new Uint8Array(await response.arrayBuffer()) };
  };
  beforeAll(() => {
    const path = join(root, 'builds', 'one', 'assets', 'big.js');
    writeFileSync(path, text);
    writeFileSync(`${path}.gz`, Bun.gzipSync(text));
    writeFileSync(`${path}.br`, brotliCompressSync(text));
  });

  test('is sent as the asker takes it, and is the file itself once opened', async () => {
    const plain = await asked('identity');
    const gzip = await asked('gzip, deflate');
    const br = await asked('gzip, deflate, br;q=1.0');
    const encodings = [plain, gzip, br].map((a) => a.response.headers.get('content-encoding'));
    expect(encodings).toEqual([null, 'gzip', 'br']);
    expect(new TextDecoder().decode(plain.wire)).toBe(text);
    expect(new TextDecoder().decode(Bun.gunzipSync(gzip.wire))).toBe(text);
    expect(brotliDecompressSync(br.wire).toString()).toBe(text);
    expect(gzip.wire.length).toBeLessThan(plain.wire.length / 10);
    expect((await asked('br;q=0, gzip')).response.headers.get('content-encoding')).toBe('gzip');
  });

  test('is proved by what the desktop gets after opening it, as any file', async () => {
    for (let i = 0; i < 2; i++) {
      const { bytes, verified } = await signedFile('/assets/big.js'); // read, then kept
      expect([new TextDecoder().decode(bytes), verified]).toEqual([text, true]);
    }
  });

  test('a file without a compressed one beside it is sent as it is', async () => {
    const { response } = await asked('gzip, br', '/assets/app.js');
    expect(response.headers.get('content-encoding')).toBeNull();
  });
});
