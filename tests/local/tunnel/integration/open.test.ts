// The quick tunnel opened with a stand-in for cloudflared: ready once its output says the address and a connection, failed
// when it exits first, and stopped with the scope that opened it.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Programs } from '#local/src/core/programs.ts';
import type { Config } from '#local/src/core/utils/config.ts';
import { TunnelService } from '#local/src/features/tunnel/index.ts';
import { cloudflaredPath } from '#local/src/features/tunnel/utils/cloudflared.ts';

const root = mkdtempSync(join(tmpdir(), 'local-tunnel-'));
const bin = join(root, 'bin');
const pidFile = join(root, 'pid');

beforeAll(() => {
  mkdirSync(bin, { recursive: true });
  process.env['AGENTLAB_LOCAL_HOME'] = root;
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const c = { port: 8123 } as Config;

// the stand-in: what it prints, then what it does
function program(script: string): void {
  const path = cloudflaredPath(bin);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

const tunnel = TunnelService.layer.pipe(Layer.provide(Programs.layer));
const opening = (said: (line: string) => void = () => undefined) =>
  Effect.gen(function* open() {
    return yield* (yield* TunnelService).open(c, said);
  });

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe('the quick tunnel', () => {
  test('is open once cloudflared has said its address and registered a connection, and ends with its scope', async () => {
    program(
      `echo $$ > '${pidFile}'\necho "Requesting new quick Tunnel"\necho "https://quiet-river.trycloudflare.com"\necho "INF Registered tunnel connection connIndex=0" >&2\nexec sleep 60`,
    );
    const lines: string[] = [];
    const address = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* scoped() {
          const way = yield* opening((l) => lines.push(l));
          return way.address;
        }),
      ).pipe(Effect.provide(tunnel)),
    );
    expect(address).toBe('https://quiet-river.trycloudflare.com');
    expect(lines).toContain('INF Registered tunnel connection connIndex=0');
    // the scope closed: cloudflared is gone
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(pid).toBeGreaterThan(0);
    expect(alive(pid)).toBe(false);
  });

  test('says it went away when cloudflared exits after it was open', async () => {
    program(`echo "https://a-b.trycloudflare.com"\necho "INF Registered tunnel connection" >&2\nsleep 0.3\nexit 0`);
    const exited = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* scoped() {
          const way = yield* opening();
          yield* way.exited;
          return way.address;
        }),
      ).pipe(Effect.provide(tunnel)),
    );
    expect(exited).toBe('https://a-b.trycloudflare.com');
  });

  test('fails with what cloudflared said when it exits before it was reachable', async () => {
    program(`echo "2026 ERR connection refused to origin"\nsleep 0.3\nexit 1`);
    const failed = await Effect.runPromise(Effect.flip(Effect.scoped(opening())).pipe(Effect.provide(tunnel)));
    expect(failed.message).toBe('connection refused to origin');
  });

  test('fails with the exit when it said nothing wrong', async () => {
    program(`exit 3`);
    const failed = await Effect.runPromise(Effect.flip(Effect.scoped(opening())).pipe(Effect.provide(tunnel)));
    expect(failed.message).toContain('stopped (exit 3) before it was reachable');
  });
});
