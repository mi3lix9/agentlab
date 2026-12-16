import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { ToolboxBrowserService } from '#backend/src/features/toolbox/browser.service.ts';
import type { Options } from '#backend/src/features/toolbox/utils/browser.ts';

// The service as a session of promises, which is how these tests drive it.
function lazy(o: Options) {
  const s = Effect.runSync(ToolboxBrowserService.make(o));
  return {
    line: (text: string) => Effect.runPromise(s.line(text)),
    running: () => Effect.runSync(s.running),
    ensureReal: () => Effect.runPromise(s.ensureReal),
    stopReal: (why: string) => Effect.runPromise(s.stopReal(why)),
    stopIfIdle: (now?: number) => Effect.runPromise(s.stopIfIdle(now)),
  };
}

// A stand-in Playwright MCP: notes each start (its arguments) and answers initialize, tools/list and tools/call.
const FAKE = `
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.STARTS, JSON.stringify(process.argv.slice(2)) + '\\n');
let buffered = '';
for await (const chunk of Bun.stdin.stream()) {
  buffered += new TextDecoder().decode(chunk);
  let i;
  while ((i = buffered.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buffered.slice(0, i));
    buffered = buffered.slice(i + 1);
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') reply({ protocolVersion: msg.params.protocolVersion, serverInfo: { name: 'pw' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'browser_navigate' }] });
    else if (msg.method === 'tools/call') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }) + '\\n');
      reply({ content: [{ type: 'text', text: 'went to ' + msg.params.arguments.url }] });
    }
  }
}
`;

let dir = '';
let sent: Record<string, unknown>[] = [];
let starts = '';

function options(): Options {
  return {
    command: [join(dir, 'pkg', 'cli.js')],
    config: join(dir, 'playwright-mcp.json'),
    profile: join(dir, 'profile'),
    cacheDir: join(dir, 'cache'),
    idleMs: 60_000,
    logFile: join(dir, 'browser-mcp.log'),
    write: (line) => sent.push(JSON.parse(line) as Record<string, unknown>),
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'browser-mcp-'));
  sent = [];
  starts = join(dir, 'starts');
  process.env['STARTS'] = starts;
  mkdirSync(join(dir, 'pkg'));
  writeFileSync(join(dir, 'pkg', 'fake.ts'), FAKE);
  writeFileSync(
    join(dir, 'pkg', 'cli.js'),
    `#!/bin/sh\nexec ${process.execPath} ${join(dir, 'pkg', 'fake.ts')} "$@"\n`,
    {
      mode: 0o755,
    },
  );
  writeFileSync(join(dir, 'pkg', 'package.json'), '{"version": "0.0.41"}');
  writeFileSync(join(dir, 'playwright-mcp.json'), '{"browser": {"userDataDir": "/home/agent/.chrome-profile"}}');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const startsSoFar = (): string[][] =>
  existsSync(starts)
    ? readFileSync(starts, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as string[])
    : [];

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } };

test('the handshake starts the real server once for the tool list, then comes from the cache', async () => {
  const server = lazy(options());
  await server.line(JSON.stringify(INIT));
  expect(sent[0]).toEqual({
    jsonrpc: '2.0',
    id: 1,
    result: { protocolVersion: '2025-11-25', serverInfo: { name: 'pw' } },
  });
  expect(server.running()).toBe(false); // stopped again: only needed for the tool list
  await server.line(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await server.line(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  expect(sent[1]).toEqual({ jsonrpc: '2.0', id: 2, result: { tools: [{ name: 'browser_navigate' }] } });
  const again = lazy(options()); // the next chat
  await again.line(JSON.stringify(INIT));
  await again.line(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }));
  expect(startsSoFar()).toHaveLength(1);
  expect(sent.at(-1)).toEqual({ jsonrpc: '2.0', id: 3, result: {} });
});

test('a browser call starts the real server, which then answers everything until it idles out', async () => {
  const server = lazy(options());
  await server.line(JSON.stringify(INIT));
  sent = [];
  await server.line(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'browser_navigate', arguments: { url: 'x' } },
    }),
  );
  for (let i = 0; i < 100 && !sent.some((m) => m['id'] === 5); i++) await Bun.sleep(20);
  expect(sent.find((m) => m['id'] === 5)).toEqual({
    jsonrpc: '2.0',
    id: 5,
    result: { content: [{ type: 'text', text: 'went to x' }] },
  });
  expect(sent.some((m) => m['method'] === 'notifications/progress')).toBe(true); // the real server's own, passed on
  expect(server.running()).toBe(true);
  expect(startsSoFar().at(-1)).toEqual(['--config', join(dir, 'playwright-mcp.json')]);
  await server.stopIfIdle(Date.now() + 30_000);
  expect(server.running()).toBe(true);
  await server.stopIfIdle(Date.now() + 61_000);
  expect(server.running()).toBe(false);
  expect(readFileSync(join(dir, 'browser-mcp.log'), 'utf8')).toContain('stopped Playwright MCP (idle 1 min)');
});

test("a profile another chat's browser holds gets a private window, from a config without the profile", async () => {
  mkdirSync(join(dir, 'profile'));
  symlinkSync(`agent-host-${process.pid}`, join(dir, 'profile', 'SingletonLock')); // a live process holds it
  const server = lazy(options());
  await server.ensureReal();
  const args = startsSoFar().at(-1) ?? [];
  expect(args.at(-1)).toBe('--isolated');
  const copy = JSON.parse(readFileSync(args[1] ?? '', 'utf8')) as { browser: Record<string, unknown> };
  expect(copy.browser).toEqual({});
  await server.stopReal('test');
});

test("a cache of the config's own mtime, to the microsecond, is used as is", async () => {
  const server = lazy(options());
  const mtime = Bun.file(join(dir, 'playwright-mcp.json')).lastModified;
  mkdirSync(join(dir, 'cache'));
  writeFileSync(
    join(dir, 'cache', 'handshake.json'),
    JSON.stringify({
      version: '0.0.41',
      config_mtime: mtime + 0.0004,
      init: { serverInfo: { name: 'cached' } },
      tools: { tools: [] },
    }),
  );
  await server.line(JSON.stringify(INIT));
  expect(sent[0]).toEqual({
    jsonrpc: '2.0',
    id: 1,
    result: { serverInfo: { name: 'cached' }, protocolVersion: '2025-11-25' },
  });
  expect(startsSoFar()).toEqual([]);
});

test('a cache from before the ms release (its mtime in seconds) is not used, and is written again', async () => {
  const server = lazy(options());
  const mtime = Bun.file(join(dir, 'playwright-mcp.json')).lastModified;
  mkdirSync(join(dir, 'cache'));
  const path = join(dir, 'cache', 'handshake.json');
  writeFileSync(
    path,
    JSON.stringify({
      version: '0.0.41',
      config_mtime: mtime / SECOND_MS,
      init: { serverInfo: { name: 'cached' } },
      tools: { tools: [] },
    }),
  );
  await server.line(JSON.stringify(INIT));
  expect(JSON.stringify(sent[0])).not.toContain('cached');
  expect(startsSoFar()).toHaveLength(1);
  const written = JSON.parse(readFileSync(path, 'utf8')) as { config_mtime: number };
  expect(Math.abs(written.config_mtime - mtime)).toBeLessThan(1);
});

test('without a real server, other requests get an empty answer, and broken lines none', async () => {
  const server = lazy(options());
  await server.line('not json');
  await server.line(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'resources/list' }));
  await server.line(JSON.stringify({ jsonrpc: '2.0', id: 'x', result: {} })); // a reply to a server that's gone
  expect(sent).toEqual([{ jsonrpc: '2.0', id: 9, result: {} }]);
});

test("a real server that can't start answers the request with an error", async () => {
  const server = lazy({ ...options(), command: [join(dir, 'missing')] });
  await server.line(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'browser_navigate', arguments: {} },
    }),
  );
  expect(sent[0]?.['id']).toBe(7);
  expect(JSON.stringify(sent[0]?.['error'])).toContain('browser tool');
});

test('a start that failed is tried again on the next browser call', async () => {
  const opts = options();
  const server = lazy({ ...opts, command: [join(dir, 'later')] });
  const call = (id: number): string =>
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'browser_navigate', arguments: { url: 'x' } },
    });
  await server.line(call(1));
  expect(server.running()).toBe(false);
  symlinkSync(opts.command[0] ?? '', join(dir, 'later')); // installed meanwhile
  await server.line(call(2));
  for (let i = 0; i < 100 && !sent.some((m) => m['id'] === 2); i++) await Bun.sleep(50);
  expect(sent.find((m) => m['id'] === 2)?.['result']).toEqual({ content: [{ type: 'text', text: 'went to x' }] });
  await server.stopReal('test over');
});
