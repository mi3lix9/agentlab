import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Effect, Exit, Layer, Scope } from 'effect';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ServerBridgeService, type Bridge } from '#local/src/features/server/index.ts';
import { TunnelCheckService } from '#local/src/features/tunnel/index.ts';

const TOKEN = 'f'.repeat(64);
const ECHO = join(import.meta.dir, '..', '..', 'support', 'echo-server.ts');
const services = Layer.mergeAll(ServerBridgeService.layer, TunnelCheckService.layer);

let bridge: Bridge;
let listening: Scope.Closeable;
let address = '';
const said: string[] = [];

const checkAddress = (target: string, token: string, options: { tries: number }) =>
  Effect.runPromise(
    Effect.gen(function* checking() {
      return yield* (yield* TunnelCheckService).check(target, token, options);
    }).pipe(Effect.provide(services)),
  );

beforeAll(async () => {
  listening = await Effect.runPromise(Scope.make());
  bridge = await Effect.runPromise(
    Effect.gen(function* starting() {
      return yield* (yield* ServerBridgeService).start({
        host: '127.0.0.1',
        port: 0,
        token: TOKEN,
        server: { command: process.execPath, args: [ECHO], env: { PATH: process.env['PATH'] ?? '' } },
        said: (line) => said.push(line),
      });
    }).pipe(Effect.provide(services), Scope.provide(listening)),
  );
  address = `http://127.0.0.1:${bridge.port}/mcp`;
});

afterAll(async () => {
  await Effect.runPromise(Scope.close(listening, Exit.succeed(undefined)));
});

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' });
  const transport = new StreamableHTTPClientTransport(new URL(address), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

const initialize = (headers: Record<string, string>) =>
  fetch(address, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    }),
  });

describe('the stdio to HTTP bridge', () => {
  test('an agent with the token lists and calls the server’s tools, and its session ends with it', async () => {
    const client = await connect(TOKEN);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(['echo']);
    const result = await client.callTool({ name: 'echo', arguments: { text: 'hi' } });
    expect(result.content).toEqual([{ type: 'text', text: 'echo: hi' }]);
    expect(bridge.sessions()).toBe(1);
    const transport = client.transport as StreamableHTTPClientTransport;
    await transport.terminateSession();
    await client.close();
    expect(bridge.sessions()).toBe(0);
    expect(said.some((l) => l.startsWith('server: echo server'))).toBe(true);
  });

  test('every request without the right token is refused before anything starts', async () => {
    for (const headers of [{}, { authorization: `Bearer ${'0'.repeat(64)}` }, { authorization: TOKEN }]) {
      const res = await initialize(headers);
      expect(res.status).toBe(401);
    }
    // a session id does not stand in for the token
    const ok = await initialize({ authorization: `Bearer ${TOKEN}` });
    const session = ok.headers.get('mcp-session-id') ?? '';
    expect(session).not.toBe('');
    const sneaky = await fetch(address, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    expect(sneaky.status).toBe(401);
    await fetch(address, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': session },
    });
    expect(bridge.sessions()).toBe(0);
  });

  test('only /mcp answers, and a session starts with initialize', async () => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect((await fetch(address.replace('/mcp', '/'), { headers: auth })).status).toBe(404);
    expect((await fetch(address, { method: 'POST', headers: auth, body: '{}' })).status).toBe(400);
    expect(
      (await fetch(address, { method: 'POST', headers: { ...auth, 'mcp-session-id': 'nope' }, body: '{}' })).status,
    ).toBe(404);
  });

  test('answers in plain JSON and has no event stream, which a quick tunnel can’t carry', async () => {
    const auth = { authorization: `Bearer ${TOKEN}` };
    const res = await initialize(auth);
    const session = res.headers.get('mcp-session-id') ?? '';
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(((await res.json()) as { result: { serverInfo: unknown } }).result.serverInfo).toBeTruthy();
    // a GET stream is refused, with a session or without one
    for (const extra of [{}, { 'mcp-session-id': session }]) {
      const stream = await fetch(address, { headers: { ...auth, accept: 'text/event-stream', ...extra } });
      expect(stream.status).toBe(405);
      expect(stream.headers.get('allow')).toBe('POST, DELETE');
    }
    // a tool call comes back as JSON too, never as an event stream
    const call = await fetch(address, {
      method: 'POST',
      headers: {
        ...auth,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-session-id': session,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
    });
    expect(call.headers.get('content-type')).toContain('application/json');
    await fetch(address, { method: 'DELETE', headers: { ...auth, 'mcp-session-id': session } });
    expect(bridge.sessions()).toBe(0);
  });

  test('the end-to-end check passes when the token is required, and fails an address that lets anyone in', async () => {
    expect(await checkAddress(address, TOKEN, { tries: 1 })).toMatchObject({ ok: true, why: '' });
    expect((await checkAddress(address, 'wrong', { tries: 1 })).ok).toBe(false);
    const open = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => Response.json({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'open' } } }),
    });
    try {
      const checked = await checkAddress(`http://127.0.0.1:${open.port}/mcp`, TOKEN, { tries: 1 });
      expect(checked.ok).toBe(false);
      expect(checked.why).toContain('without the token');
    } finally {
      await open.stop(true);
    }
    expect(bridge.sessions()).toBe(0);
  });
});
