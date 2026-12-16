// agentlab-local's relay on the hub: a code from the sheet pairs a computer once; it reports its quick tunnel; the
// agent's connector reaches the tunnel only through /local/<id>/mcp, with the computer's token.
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  editCluster,
  get,
  post,
  proved,
  testHub,
  type Answer,
  type TestHub,
} from '#tests/backend/support/hub/harness.ts';

const SARA = proved('sara@example.com');
const BOB = proved('bob@example.com');
const TUNNEL = 'https://quiet-river-demo-test.trycloudflare.com';
const HOOKS = 'agents-hooks.example.com';
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
};

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

const relayOn = () => {
  editCluster(t, (conf) => {
    conf['hooks_domain'] = HOOKS;
  });
};
const code = (a: Answer) => (a.json as { message: { pairing: { code: string } } }).message.pairing.code;
const page = (a: Answer) => a.json as { relay: string; pairing: unknown; computer: Record<string, unknown> | null };

async function pairComputer(name = 'laptop', token?: string) {
  relayOn();
  const started = await post(t, '/api/agents/sara/computer/pair', {}, SARA);
  const paired = await post(t, '/local/pair', {
    code: code(started),
    agent: 'sara',
    name,
    ...(token ? { token } : {}),
  });
  return { started, paired, ...(paired.json as { id: string; token: string }) };
}

const asComputer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('the sheet', () => {
  test('has no relay and no pairing on a hub without hooks_domain', async () => {
    const r = await get(t, '/api/agents/sara/computer', SARA);
    expect(page(r)).toEqual({ relay: '', pairing: null, computer: null });
    expect((await post(t, '/api/agents/sara/computer/pair', {}, SARA)).status).toBe(400);
  });

  test('starts a pairing: a code that lasts 15 minutes, the same one until it is used', async () => {
    relayOn();
    const first = await post(t, '/api/agents/sara/computer/pair', {}, SARA);
    const pairing = page({ ...first, json: (first.json as { message: unknown }).message }).pairing as {
      code: string;
      expiresMs: number;
    };
    expect(pairing.code).toMatch(/^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
    expect(pairing.expiresMs - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(code(await post(t, '/api/agents/sara/computer/pair', {}, SARA))).toBe(pairing.code);
    expect(page(await get(t, '/api/agents/sara/computer', SARA)).relay).toBe(`https://${HOOKS}`);
  });

  test('reads a computer file from before the times were ms: seen and the code’s expiry are in seconds', async () => {
    relayOn();
    mkdirSync(join(t.env.data, 'computers'), { recursive: true });
    const legacy = {
      id: '0123456789abcdef',
      agent: 'sara',
      paired: true,
      name: 'laptop',
      token: 'ab'.repeat(32),
      url: TUNNEL,
      seen: 1_800_000_000.5,
      why: '',
      pairing: { code: 'AAAA-BBBB', expires: 1_800_000_900 },
    };
    writeFileSync(join(t.env.data, 'computers', 'sara.json'), JSON.stringify(legacy));
    const shown = page(await get(t, '/api/agents/sara/computer', SARA));
    expect(shown.computer).toMatchObject({ seenMs: 1_800_000_000_500, name: 'laptop' });
    expect(shown.pairing).toEqual({ code: 'AAAA-BBBB', expiresMs: 1_800_000_900_000 });
  });

  test('is the owner’s alone', async () => {
    relayOn();
    expect((await get(t, '/api/agents/sara/computer', BOB)).status).toBe(403);
    expect((await post(t, '/api/agents/sara/computer/pair', {}, BOB)).status).toBe(403);
  });
});

describe('pairing', () => {
  test('spends the code and gives the computer its id and a token the hub made', async () => {
    const p = await pairComputer();
    expect(p.paired.status).toBe(200);
    expect(p.id).toMatch(/^[0-9a-f]{16}$/);
    expect(p.token).toMatch(/^[0-9a-f]{64}$/);
    const after = page(await get(t, '/api/agents/sara/computer', SARA));
    expect(after.pairing).toBeNull();
    expect(after.computer).toMatchObject({
      name: 'laptop',
      address: `https://${HOOKS}/local/${p.id}/mcp`,
      token: p.token,
      online: false,
    });
    // the code works once
    const again = await post(t, '/local/pair', { code: 'AAAA-BBBB', agent: 'sara', name: 'laptop' });
    expect(again.status).toBe(403);
  });

  test('keeps the token an install from before the relay brings, so its connector keeps working', async () => {
    const old = 'ab'.repeat(32);
    const p = await pairComputer('laptop', old);
    expect(p.token).toBe(old);
  });

  test('pairing again keeps the same id and token: the connector never changes', async () => {
    const first = await pairComputer();
    const started = await post(t, '/api/agents/sara/computer/pair', {}, SARA);
    const second = await post(t, '/local/pair', { code: code(started), agent: 'sara', name: 'desktop' });
    expect(second.json).toEqual({ id: first.id, token: first.token });
  });

  test('refuses a wrong code, another agent’s code and a malformed request, and slows a guesser down', async () => {
    relayOn();
    await post(t, '/api/agents/sara/computer/pair', {}, SARA);
    expect((await post(t, '/local/pair', { code: 'AAAA-BBBB', agent: 'sara', name: 'laptop' })).status).toBe(403);
    expect((await post(t, '/local/pair', { code: 'AAAA-BBBB', agent: 'bob', name: 'laptop' })).status).toBe(403);
    expect((await post(t, '/local/pair', { code: 'nope', agent: 'sara', name: 'laptop' })).status).toBe(400);
    for (let i = 0; i < 12; i += 1) await post(t, '/local/pair', { code: 'AAAA-BBBB', agent: 'sara', name: 'laptop' });
    expect((await post(t, '/local/pair', { code: 'AAAA-BBBB', agent: 'sara', name: 'laptop' })).status).toBe(429);
  });

  test('keeps the computer’s token in a file only the hub can read', async () => {
    await pairComputer();
    expect(statSync(join(t.env.data, 'computers', 'sara.json')).mode & 0o777).toBe(0o600);
  });
});

describe('reports', () => {
  test('say where the tunnel is, and the sheet shows the computer online', async () => {
    const p = await pairComputer();
    const r = await post(t, `/local/${p.id}/report`, { url: TUNNEL }, asComputer(p.token));
    expect(r.status).toBe(200);
    expect(page(await get(t, '/api/agents/sara/computer', SARA)).computer).toMatchObject({ online: true, why: '' });
    await post(t, `/local/${p.id}/report`, { url: TUNNEL, why: 'nothing answers' }, asComputer(p.token));
    expect(page(await get(t, '/api/agents/sara/computer', SARA)).computer).toMatchObject({ why: 'nothing answers' });
  });

  test('only a quick tunnel’s address is taken, and only with the token', async () => {
    const p = await pairComputer();
    for (const url of ['http://169.254.169.254', 'https://evil.example.com', 'https://x.trycloudflare.com.evil.com']) {
      expect((await post(t, `/local/${p.id}/report`, { url }, asComputer(p.token))).status).toBe(400);
    }
    expect((await post(t, `/local/${p.id}/report`, { url: TUNNEL })).status).toBe(401);
    expect((await post(t, `/local/${p.id}/report`, { url: TUNNEL }, asComputer('00'.repeat(32)))).status).toBe(401);
    expect((await post(t, '/local/0123456789abcdef/report', { url: TUNNEL }, asComputer(p.token))).status).toBe(404);
  });

  test('can rotate the token, which the connector must then use', async () => {
    const p = await pairComputer();
    const next = 'cd'.repeat(32);
    await post(t, `/local/${p.id}/report`, { url: TUNNEL, token: next }, asComputer(p.token));
    expect((await post(t, `/local/${p.id}/mcp`, INITIALIZE, asComputer(p.token))).status).toBe(401);
    expect((await post(t, `/local/${p.id}/mcp`, INITIALIZE, asComputer(next))).status).toBe(200);
  });
});

describe('the connector’s address', () => {
  async function ready() {
    const p = await pairComputer();
    await post(t, `/local/${p.id}/report`, { url: TUNNEL }, asComputer(p.token));
    return p;
  }

  test('passes a request to the tunnel and the answer back, session and all', async () => {
    const p = await ready();
    const r = await post(t, `/local/${p.id}/mcp`, INITIALIZE, { ...asComputer(p.token), accept: 'application/json' });
    expect(r.status).toBe(200);
    expect(r.headers['mcp-session-id']).toBe('session-1');
    expect(r.json).toMatchObject({ result: { serverInfo: { name: 'fake-computer' } } });
    expect(t.up.tunnelCalls.at(-1)).toMatchObject({
      host: 'quiet-river-demo-test.trycloudflare.com',
      method: 'POST',
      path: '/mcp',
    });
    expect(t.up.tunnelCalls.at(-1)?.headers.get('authorization')).toBe(`Bearer ${p.token}`);
  });

  test('refuses without the token, with a wrong one, and for a computer it does not know', async () => {
    const p = await ready();
    const before = t.up.tunnelCalls.length;
    expect((await post(t, `/local/${p.id}/mcp`, INITIALIZE)).status).toBe(401);
    expect((await post(t, `/local/${p.id}/mcp`, INITIALIZE, asComputer('00'.repeat(32)))).status).toBe(401);
    expect((await post(t, '/local/0123456789abcdef/mcp', INITIALIZE, asComputer(p.token))).status).toBe(404);
    expect(t.up.tunnelCalls.length).toBe(before);
  });

  test('has no event stream: a GET is refused, not passed on', async () => {
    const p = await ready();
    const r = await get(t, `/local/${p.id}/mcp`, asComputer(p.token));
    expect(r.status).toBe(405);
    expect(r.headers['allow']).toBe('POST, DELETE');
    expect(t.up.tunnelCalls).toEqual([]);
  });

  test('says so when the computer is off, or has not reported yet', async () => {
    const p = await pairComputer();
    expect((await post(t, `/local/${p.id}/mcp`, INITIALIZE, asComputer(p.token))).status).toBe(502);
    await post(t, `/local/${p.id}/report`, { url: TUNNEL }, asComputer(p.token));
    t.up.tunnelsDown.add('quiet-river-demo-test.trycloudflare.com');
    const r = await post(t, `/local/${p.id}/mcp`, INITIALIZE, asComputer(p.token));
    expect(r.status).toBe(502);
    expect(JSON.stringify(r.json)).toContain('not answering');
  });
});

describe('forgetting', () => {
  test('the computer forgets itself with its token; the sheet’s Forget does the same', async () => {
    const p = await pairComputer();
    expect((await post(t, `/local/${p.id}/forget`, {}, asComputer('00'.repeat(32)))).status).toBe(401);
    expect((await post(t, `/local/${p.id}/forget`, {}, asComputer(p.token))).status).toBe(200);
    expect(page(await get(t, '/api/agents/sara/computer', SARA)).computer).toBeNull();
    expect((await post(t, `/local/${p.id}/mcp`, INITIALIZE, asComputer(p.token))).status).toBe(404);
    const again = await pairComputer();
    expect((await post(t, '/api/agents/sara/computer/forget', {}, SARA)).status).toBe(200);
    expect(page(await get(t, '/api/agents/sara/computer', SARA)).computer).toBeNull();
    expect((await post(t, `/local/${again.id}/mcp`, INITIALIZE, asComputer(again.token))).status).toBe(404);
  });
});
