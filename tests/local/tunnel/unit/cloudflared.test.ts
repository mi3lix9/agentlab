// cloudflared is fetched into the program's own folder, from a release served here, and kept only when its SHA-256 is
// the pinned one.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Programs } from '#local/src/core/programs.ts';
import { TunnelCloudflaredService } from '#local/src/features/tunnel/index.ts';
import {
  ASSETS,
  assetFor,
  CLOUDFLARED_VERSION,
  cloudflaredPath,
} from '#local/src/features/tunnel/utils/cloudflared.ts';

const PROGRAM = '#!/bin/sh\necho cloudflared\n';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const original = { ...ASSETS['linux-x64'] } as (typeof ASSETS)[string];

let server: ReturnType<typeof Bun.serve>;
let served = PROGRAM;
const roots: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === `/${original.file}` ? new Response(served) : new Response('no', { status: 404 }),
  });
});

afterEach(() => {
  ASSETS['linux-x64'] = original; // the pinned values, put back
  served = PROGRAM;
});

afterAll(async () => {
  await server.stop(true);
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function folder() {
  const root = mkdtempSync(join(tmpdir(), 'local-cloudflared-'));
  roots.push(root);
  process.env['AGENTLAB_LOCAL_CLOUDFLARED_BASE'] = `http://127.0.0.1:${server.port}`;
  return root;
}

const ensuring = (said: (line: string) => void, dir: string, platform: NodeJS.Platform, arch: NodeJS.Architecture) =>
  Effect.gen(function* ensure() {
    const lines = (line: string) =>
      Effect.sync(() => {
        said(line);
      });
    return yield* (yield* TunnelCloudflaredService).ensure(lines, dir, platform, arch);
  }).pipe(Effect.provide(TunnelCloudflaredService.layer.pipe(Layer.provide(Programs.layer))));

const ensure = (...args: Parameters<typeof ensuring>) => Effect.runPromise(ensuring(...args));
const refusal = (...args: Parameters<typeof ensuring>) => Effect.runPromise(Effect.flip(ensuring(...args)));

describe('cloudflared', () => {
  test('is pinned for every system agentlab-local is built for, each with a SHA-256', () => {
    expect(Object.keys(ASSETS).toSorted()).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-x64',
    ]);
    for (const a of Object.values(ASSETS)) expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(assetFor('freebsd', 'x64')).toBeUndefined();
    expect(CLOUDFLARED_VERSION).toMatch(/^\d{4}\.\d+\.\d+$/);
  });

  test('is downloaded when it matches the pinned checksum, kept in the folder and runnable', async () => {
    const dir = folder();
    ASSETS['linux-x64'] = { file: original.file, sha256: sha(PROGRAM) };
    const lines: string[] = [];
    const path = await ensure((l) => lines.push(l), dir, 'linux', 'x64');
    expect(path).toBe(cloudflaredPath(dir, 'linux'));
    expect(readFileSync(path, 'utf8')).toBe(PROGRAM);
    expect(statSync(path).mode & 0o111).not.toBe(0);
    expect(lines).toEqual([`Getting cloudflared ${CLOUDFLARED_VERSION} (about 40 MB, once)`]);
    // nothing else is left in the folder, and a second call fetches nothing
    expect(readdirSync(dir)).toEqual([`cloudflared-${CLOUDFLARED_VERSION}`]);
    served = 'changed';
    expect(await ensure((l) => lines.push(l), dir, 'linux', 'x64')).toBe(path);
    expect(lines).toHaveLength(1);
  });

  test('is refused, and nothing is kept, when the download is not the pinned one', async () => {
    const dir = folder();
    served = 'something else';
    const refused = await refusal(() => undefined, dir, 'linux', 'x64');
    expect(refused.message).toMatch(/checksum/);
    expect(existsSync(cloudflaredPath(dir, 'linux'))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  test('says so when the release does not have the file, or there is no build for the system', async () => {
    const dir = folder();
    process.env['AGENTLAB_LOCAL_CLOUDFLARED_BASE'] = `http://127.0.0.1:${server.port}/missing`;
    const missing = await refusal(() => undefined, dir, 'linux', 'x64');
    expect(missing.message).toMatch(/answered 404/);
    const unbuilt = await refusal(() => undefined, dir, 'freebsd', 'x64');
    expect(unbuilt.message).toMatch(/no cloudflared build/);
  });

  test('an older version’s file is removed once the pinned one is in', async () => {
    const dir = folder();
    writeFileSync(join(dir, 'cloudflared-2025.1.0'), 'old');
    ASSETS['linux-x64'] = { file: original.file, sha256: sha(PROGRAM) };
    await ensure(() => undefined, dir, 'linux', 'x64');
    expect(readdirSync(dir)).toEqual([`cloudflared-${CLOUDFLARED_VERSION}`]);
  });
});
