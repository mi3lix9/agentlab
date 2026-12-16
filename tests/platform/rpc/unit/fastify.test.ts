import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import Fastify from 'fastify';
import { bridge, KEY_HEADER } from '@agentlab/core/bridge';
import { refuse, serve, useContracts } from '#packages/platform/src/rpc/fastify.ts';
import { CallError, client } from '@agentlab/core/rpc';

const app = Fastify();
let base = '';
const started: string[] = [];
const unexpected: [string, unknown][] = [];

beforeAll(async () => {
  useContracts(app, (where, error) => unexpected.push([where, error]));
  serve(app, bridge.start, async (input, req) => {
    await Promise.resolve();
    if (req.headers[KEY_HEADER] !== 'k') throw refuse(401, 'bad key');
    started.push(`${input.project}|${input.tier}|${input.title ?? ''}`);
    return { threadId: `t-${input.requestId}` };
  });
  serve(app, bridge.triage, async () => {
    await Promise.resolve();
    return { text: 42 } as unknown as { text: string }; // a handler that breaks the contract
  });
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});

afterAll(async () => {
  await app.close();
});

describe('a contract served and called', () => {
  test('defaults are applied on the server and the typed result comes back', async () => {
    const t3 = client(bridge, { base, headers: { [KEY_HEADER]: 'k' } });
    expect(await t3.start({ requestId: 'r1', message: 'hi', title: 'Fix it' })).toEqual({ threadId: 't-r1' });
    expect(started).toEqual(['/workspace|default|Fix it']);
  });

  test("a refusal reaches the caller as a CallError with the server's words", async () => {
    const t3 = client(bridge, { base, headers: { [KEY_HEADER]: 'nope' } });
    const err = await t3.start({ requestId: 'r2', message: 'hi' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CallError);
    expect(err).toMatchObject({ status: 401, message: 'bad key' });
  });

  test('bad input never leaves the client; a server that breaks its contract answers 500', async () => {
    const t3 = client(bridge, { base });
    const tooLong = await t3.triage({ message: 'x'.repeat(80_001) }).catch((e: unknown) => e);
    expect(tooLong).toBeInstanceOf(Error);
    expect(tooLong).not.toBeInstanceOf(CallError);
    const err = await t3.triage({ message: 'x' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 500 });
    expect(unexpected.map(([where]) => where)).toEqual(['POST /api/t3/triage']); // the failure is logged, a refusal is not
  });

  test('a server that is not there is status 0', async () => {
    const t3 = client(bridge, { base: 'http://127.0.0.1:9', timeoutMs: 2000 });
    const err = await t3.stop({ thread: 't' }).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 0 });
  });
});

describe('a response that breaks its contract', () => {
  test('is logged with the issues found in it', async () => {
    const own = Fastify();
    const logged: unknown[] = [];
    useContracts(own, (_where, error) => logged.push(error));
    serve(own, bridge.triage, () => Promise.resolve({ text: 42 } as unknown as { text: string }));
    await own.ready();
    const r = await own.inject({ method: 'POST', url: '/api/t3/triage', payload: { message: 'x' } });
    await own.close();
    expect(r.statusCode).toBe(500);
    expect(String((logged[0] as Error).message)).toMatch(/POST \/api\/t3\/triage broke its contract: text: /);
  });
});
