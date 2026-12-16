import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { ToolboxDockerService } from '#backend/src/features/toolbox/docker.service.ts';
import { ToolboxExecService } from '#backend/src/features/toolbox/exec.service.ts';
import type { Options } from '#backend/src/features/toolbox/utils/docker.ts';

let dir = '';
let engine: Server | null = null;
let asked: string[][] = [];
let containers = '';

// The engine as supervisord starts it: an echo server that shouts back, and closes its side when the client does.
function startEngine(path: string): void {
  engine = createServer({ allowHalfOpen: true }, (sock) => {
    sock.on('error', () => undefined); // a probe that hangs up at once
    sock.on('data', (d: Buffer) => {
      sock.write(d.toString().toUpperCase());
    });
    sock.on('end', () => {
      sock.end('BYE');
    });
  });
  engine.listen(path);
}

const options = (): Options => ({
  socket: join(dir, 'docker.sock'),
  engine: join(dir, 'dockerd.sock'),
  idleMs: 60_000,
  startWaitMs: 5000,
});

// The commands as supervisord and docker would answer them.
const exec = Layer.succeed(
  ToolboxExecService,
  ToolboxExecService.of({
    run: (cmd) =>
      Effect.sync(() => {
        asked.push([...cmd]);
        if (cmd.at(-2) === 'start' && !engine) startEngine(join(dir, 'dockerd.sock'));
        return { code: 0, stdout: cmd[0] === 'docker' ? containers : '' };
      }),
  }),
);

const proxyOf = (o: Options) => Effect.runSync(ToolboxDockerService.make(o).pipe(Effect.provide(exec)));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'docker-'));
  asked = [];
  containers = '';
  engine = null;
});
afterEach(() => {
  engine?.close();
  rmSync(dir, { recursive: true, force: true });
});

function talk(path: string, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect({ path, allowHalfOpen: true });
    let got = '';
    sock.on('data', (d: Buffer) => {
      got += d.toString();
    });
    sock.on('end', () => {
      resolve(got);
    });
    sock.on('error', reject);
    // a half-close, as docker exec does at the end of stdin
    sock.on('connect', () => {
      sock.end(text);
    });
  });
}

test('the first client starts the engine; its bytes and its half-close pass through both ways', async () => {
  const o = options();
  const proxy = proxyOf(o);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* listening() {
        yield* proxy.listen;
        yield* Effect.promise(async () => {
          expect(statSync(o.socket).mode & 0o777).toBe(0o600);
          expect(await talk(o.socket, 'ping')).toBe('PINGBYE');
          expect(asked.filter((c) => c.includes('dockerd'))).toEqual([
            ['supervisorctl', '-c', '/etc/agent-supervisord.conf', 'start', 'dockerd'],
          ]);
          expect(await talk(o.socket, 'again')).toBe('AGAINBYE');
          expect(asked.filter((c) => c.at(-2) === 'start')).toHaveLength(1); // already up: no second start
          for (let i = 0; i < 50 && proxy.state.clients; i++) await Bun.sleep(10);
          expect(proxy.state.clients).toBe(0);
        });
      }),
    ),
  );
});

test('clients arriving together share one start', async () => {
  const proxy = proxyOf(options());
  await Effect.runPromise(
    Effect.all([proxy.ensureEngine, proxy.ensureEngine, proxy.ensureEngine], { concurrency: 'unbounded' }),
  );
  expect(asked.filter((c) => c.at(-2) === 'start')).toHaveLength(1);
});

test('the engine stops only when idle long enough, with no clients and no running containers', async () => {
  const proxy = proxyOf(options());
  const idle = (ms: number) => Effect.runPromise(proxy.stopIfIdle(Date.now() + ms));
  expect(await idle(120_000)).toBe(false); // not running: nothing to stop
  await Effect.runPromise(proxy.ensureEngine);
  proxy.state.lastUsed = Date.now();
  expect(await idle(30_000)).toBe(false);
  proxy.state.clients = 1;
  expect(await idle(120_000)).toBe(false);
  proxy.state.clients = 0;
  containers = 'abc123\n';
  expect(await idle(120_000)).toBe(false);
  containers = '';
  expect(await idle(120_000)).toBe(true);
  expect(asked.at(-1)).toEqual(['supervisorctl', '-c', '/etc/agent-supervisord.conf', 'stop', 'dockerd']);
});
