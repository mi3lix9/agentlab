// The running instance over stand-ins for its server, tunnel, check and hub: it reports the tunnel, records what the
// check found in running.json, and a stop signal closes everything and clears the file.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Fiber, Layer } from 'effect';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunningStore } from '#local/src/core/running.ts';
import type { Config } from '#local/src/core/utils/config.ts';
import { HubRefused, HubService } from '#local/src/features/hub/index.ts';
import { InstanceFailed, InstanceService } from '#local/src/features/instance/index.ts';
import { ServerService } from '#local/src/features/server/index.ts';
import { TunnelCheckService, TunnelService } from '#local/src/features/tunnel/index.ts';

const root = mkdtempSync(join(tmpdir(), 'local-instance-'));
const events: string[] = [];
const reports: { url: string; why: string }[] = [];
let refuse = 0; // the status the hub refuses with, or 0 when it takes the report

beforeAll(() => {
  mkdirSync(root, { recursive: true });
  process.env['AGENTLAB_LOCAL_HOME'] = root;
});

afterEach(() => {
  events.length = 0;
  reports.length = 0;
  refuse = 0;
  rmSync(join(root, 'running.json'), { force: true });
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const config: Config = {
  version: 2,
  name: 'laptop',
  level: 'files',
  folders: [root],
  port: 8123,
  token: 'ab'.repeat(32),
  hub: 'https://relay.example.com',
  id: '0123456789abcdef',
};

const stands = Layer.mergeAll(
  Layer.succeed(HubService, {
    pair: () => Effect.die('not paired here'),
    report: (_c, request) =>
      refuse
        ? Effect.fail(new HubRefused({ message: 'Unauthorized', status: refuse }))
        : Effect.sync(() => {
            reports.push({ url: request.url, why: request.why });
          }),
    forget: () => Effect.void,
  }),
  Layer.succeed(ServerService, {
    start: () =>
      Effect.acquireRelease(Effect.succeed({ port: 4242, sessions: () => 0 }), () =>
        Effect.sync(() => {
          events.push('server closed');
        }),
      ),
    freePort: () => Effect.succeed(8000),
    telemetryOff: () => Effect.succeed('/nowhere'),
  }),
  Layer.succeed(TunnelService, {
    open: () =>
      Effect.acquireRelease(Effect.succeed({ address: 'https://t.trycloudflare.com', exited: Effect.never }), () =>
        Effect.sync(() => {
          events.push('tunnel closed');
        }),
      ),
  }),
  Layer.succeed(TunnelCheckService, {
    check: () => Effect.succeed({ ok: true, why: '', at: Date.now() }),
  }),
  RunningStore.layer,
);
const live = Layer.mergeAll(InstanceService.layer.pipe(Layer.provide(stands)), RunningStore.layer);

// the instance's file now
const running = (): { phase: string; address: string; tunnel: string; error: string } | undefined => {
  try {
    return JSON.parse(readFileSync(join(root, 'running.json'), 'utf8')) as ReturnType<typeof running>;
  } catch {
    return undefined;
  }
};

const said: string[] = [];
const run = (c: Config) =>
  Effect.gen(function* running() {
    return yield* (yield* InstanceService).run(c, (line) =>
      Effect.sync(() => {
        said.push(line);
      }),
    );
  }).pipe(Effect.provide(live));

// waits until the instance's file says `phase`
const until = (phase: string) =>
  Effect.gen(function* waiting() {
    for (let i = 0; i < 200 && running()?.phase !== phase; i += 1) yield* Effect.sleep(25);
    expect(running()?.phase).toBe(phase);
  });

describe('the instance', () => {
  test('reports its tunnel, records the check, and a stop signal closes everything and clears its file', async () => {
    await Effect.runPromise(
      Effect.gen(function* instance() {
        const fiber = yield* Effect.forkChild(run(config));
        yield* until('up');
        expect(running()).toMatchObject({
          phase: 'up',
          tunnel: 'https://t.trycloudflare.com',
          address: `https://relay.example.com/local/${config.id}/mcp`,
          error: '',
        });
        expect(reports).toEqual([{ url: 'https://t.trycloudflare.com', why: '' }]);
        process.emit('SIGTERM');
        yield* Fiber.join(fiber);
      }),
    );
    expect(events).toEqual(['tunnel closed', 'server closed']);
    expect(running()).toBeUndefined();
    expect(said).toContain('stopping: SIGTERM');
    said.length = 0;
  });

  test('a hub that no longer knows this computer ends in failed, asking for the command again', async () => {
    refuse = 401;
    await Effect.runPromise(
      Effect.gen(function* instance() {
        const fiber = yield* Effect.forkChild(run(config));
        yield* until('failed');
        expect(running()?.error).toContain('run the command from the hub’s sheet again');
        expect(reports).toEqual([]);
        process.emit('SIGTERM');
        yield* Fiber.join(fiber);
      }),
    );
    said.length = 0;
  });

  test('not paired: it says so and ends, leaving failed in its file', async () => {
    await Effect.runPromise(run({ ...config, hub: '', id: '' }));
    expect(running()).toMatchObject({ phase: 'failed' });
    expect(running()?.error).toContain('not paired with a hub yet');
    expect(events).toEqual([]);
    said.length = 0;
  });

  test('refuses to start beside another instance that is running', async () => {
    // process 1 is always there
    writeFileSync(
      join(root, 'running.json'),
      JSON.stringify({ pid: 1, startedAt: Date.now(), phase: 'up', address: '', tunnel: '', error: '', check: null }),
    );
    const failed = await Effect.runPromise(Effect.flip(run(config)));
    expect(failed).toBeInstanceOf(InstanceFailed);
    expect(failed.message).toContain('already running (process 1)');
  });
});
