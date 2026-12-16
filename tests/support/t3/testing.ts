// T3 for tests: its MCP endpoint and RPC socket as a fake server, and a client whose operations a test gives (the rest
// fail loudly if called).
import { Effect } from 'effect';
import type { T3Client } from '@agentlab/t3';

export interface FakeMcp {
  url: string; // the MCP endpoint, for a config's `mcp`
  calls: { tool: string; arguments: Record<string, unknown> }[];
  stop: () => void;
}

// T3's MCP tools and orchestration commands, answered by `tools` (an Error is T3's refusal); the token is `t0k`.
export function fakeT3Mcp(tools: Record<string, (args: Record<string, unknown>) => unknown>): FakeMcp {
  const calls: FakeMcp['calls'] = [];
  const rpc = (id: unknown, result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
  const exitOf = (value: unknown) =>
    value instanceof Error
      ? { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { message: 'Failed to dispatch', detail: value.message } }] }
      : { _tag: 'Success', value };
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (req, srv) => {
      if (req.headers.get('authorization') !== 'Bearer t0k') return new Response('no', { status: 401 });
      const url = new URL(req.url);
      if (url.pathname === '/ws') {
        if (url.searchParams.get('orchestrationProtocol') !== '2') return new Response(null, { status: 426 });
        return srv.upgrade(req) ? undefined : new Response(null, { status: 400 });
      }
      if (req.method === 'DELETE') return new Response(null, { status: 200 });
      if (req.method !== 'POST') return new Response(null, { status: 405 });
      const msg = (await req.json()) as { id?: unknown; method?: string; params?: Record<string, unknown> };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      if (msg.method === 'initialize') {
        return rpc(msg.id, {
          protocolVersion: msg.params?.['protocolVersion'],
          capabilities: { tools: {} },
          serverInfo: { name: 'fake-t3', version: '1' },
        });
      }
      const name = String(msg.params?.['name']);
      const args = (msg.params?.['arguments'] ?? {}) as Record<string, unknown>;
      calls.push({ tool: name, arguments: args });
      const tool = tools[name];
      const value = tool ? tool(args) : new Error(`no tool ${name}`);
      if (value instanceof Error)
        return rpc(msg.id, { isError: true, content: [{ type: 'text', text: value.message }] });
      return rpc(msg.id, { content: [{ type: 'text', text: JSON.stringify(value ?? null) }] });
    },
    websocket: {
      message: (ws, data) => {
        const msg = JSON.parse(String(data)) as { id: string; tag: string; payload: Record<string, unknown> };
        if (msg.tag !== 'orchestration.dispatchCommand') return;
        const type = String(msg.payload['type']);
        calls.push({ tool: type, arguments: msg.payload });
        const command = tools[type];
        ws.send(JSON.stringify({ _tag: 'Exit', requestId: msg.id, exit: exitOf(command ? command(msg.payload) : {}) }));
      },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    calls,
    stop: () => {
      void server.stop(true);
    },
  };
}

// A client with only these operations; any other dies naming itself.
export function stubClient(given: Partial<T3Client>): T3Client {
  return new Proxy(given as T3Client, {
    get: (target, name: string) =>
      name in target ? target[name as keyof T3Client] : () => Effect.die(new Error(`t3.${name} is not stubbed`)),
  });
}
