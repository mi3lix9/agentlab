import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { THREAD_HEADER } from '@agentlab/core/mcp';
import { main, relay } from '#backend/src/core/stdio-relay.ts';

let dir = '';
let server: ReturnType<typeof Bun.serve>;
let closed = ''; // a port that was just freed: refuses at once (a fixed port may hang on WSL's network)
const KEY = 'a'.repeat(64);
const seen: { thread: string | null; body: string }[] = [];

beforeAll(async () => {
  const freed = Bun.serve({ port: 0, fetch: () => new Response('') });
  closed = `http://127.0.0.1:${freed.port}/mcp`;
  await freed.stop(true);
  dir = mkdtempSync(join(tmpdir(), 'docket-mcp-'));
  writeFileSync(join(dir, 'key'), `${KEY}\n`);
  writeFileSync(join(dir, 'other'), 'f'.repeat(64)); // another agent's key
  // the Accounts app's relay route as the relay sees it: this agent's key only, one answer per request
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (req.headers.get('authorization') !== `Bearer ${KEY}`) return new Response('', { status: 401 });
      const body = await req.text();
      seen.push({ thread: req.headers.get(THREAD_HEADER), body });
      const message = JSON.parse(body) as { id?: number; method: string };
      if (message.id === undefined) return new Response('', { status: 202 });
      return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'get_issue' }] } });
    },
  });
});
afterAll(async () => {
  await server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

test("the relay brings T3's thread, and only this agent's key is taken", async () => {
  const to = { url: `http://127.0.0.1:${server.port}/mcp`, key: join(dir, 'key') };
  const answer = JSON.parse(await relay(LIST, 't-qa', to)) as { result: { tools: { name: string }[] } };
  expect(answer.result.tools.map((t) => t.name)).toEqual(['get_issue']);
  expect(seen.at(-1)).toEqual({ thread: 't-qa', body: LIST });
  expect(await relay(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), 't-qa', to)).toBe('');
  const refused = JSON.parse(await relay(LIST, 't-qa', { ...to, key: join(dir, 'other') })) as {
    id: number;
    jsonrpc: string;
    error: { code: number; message: string };
  };
  expect(refused).toEqual({
    id: 1,
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Docket refused this chat (401)' },
  });
  const down = JSON.parse(await relay(LIST, 't-qa', { ...to, url: closed })) as {
    error: { message: string };
  };
  expect(down.error.message).toContain('not reachable');
  const noKey = JSON.parse(await relay(LIST, 't-qa', { ...to, key: join(dir, 'missing') })) as {
    error: { message: string };
  };
  expect(noKey.error.message).toContain('not reachable');
});

test('a line that is not JSON gets no answer, and a notification never gets an error', async () => {
  const to = { url: closed, key: join(dir, 'key') };
  expect(await relay('not json', 't', to)).toBe('');
  expect(await relay(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled' }), 't', to)).toBe('');
});

test('stdin is read line by line, blank lines skipped, the last line without its newline too', async () => {
  const sent: [string, string][] = [];
  const written: string[] = [];
  const chunks = [`${LIST}\n\n{"jsonrpc":"2.0",`, '"id":2,"method":"ping"}'].map((c) => new TextEncoder().encode(c));
  await main(
    undefined,
    chunks,
    (l) => written.push(l),
    't-qa',
    (line, thread) => {
      sent.push([line, thread]);
      return Promise.resolve('{"ok":1}');
    },
  );
  expect(sent).toEqual([
    [LIST, 't-qa'],
    ['{"jsonrpc":"2.0","id":2,"method":"ping"}', 't-qa'],
  ]);
  expect(written).toEqual(['{"ok":1}\n', '{"ok":1}\n']);
});
