import { describe, expect, test } from 'bun:test';
import * as onboarding from '#backend/src/features/sign-ins/utils/onboarding.ts';
import { pairing as effects } from '#backend/src/features/pairing/index.ts';
import { SignIns } from '#backend/src/features/sign-ins/utils/signin.ts';
import { testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';
import { Effect } from 'effect';

// the pairing functions as promises
const pairing = {
  NO_DEVICE: effects.NO_DEVICE,
  pair: (...args: Parameters<typeof effects.pair>) => Effect.runPromise(effects.pair(...args)),
  devices: (...args: Parameters<typeof effects.devices>) => Effect.runPromise(effects.devices(...args)),
  revoke: (...args: Parameters<typeof effects.revoke>) => Effect.runPromise(effects.revoke(...args)),
  browserSession: (
    ctx: TestCtx,
    browser: Parameters<typeof effects.browserSession>[1],
    io?: Parameters<typeof effects.browserSession>[3],
  ) => Effect.runPromise(effects.browserSession(ctx, browser, Effect.runPromise, io)),
};

describe('onboarding', () => {
  test('finishing needs an AI sign-in, and done needs the finish', async () => {
    const ctx = testCtx();
    const signedIn: Record<string, boolean> = { claude: false, codex: false, github: false };
    const signIns = new SignIns(ctx);
    signIns.check = (flow) => Promise.resolve({ signedIn: signedIn[flow] ?? false, detail: '' });
    const fresh = async () => {
      for (const f of Object.keys(signedIn)) await signIns.refresh(f);
    };
    expect(await onboarding.finish(ctx, signIns)).toBe('Sign in to Claude Code or Codex first.');
    expect((await onboarding.state(ctx, signIns)).done).toBe(false);
    signedIn['codex'] = true;
    await fresh();
    const st = await onboarding.state(ctx, signIns);
    expect([st.ready, st.done]).toEqual([true, false]);
    expect(st.steps.map((s) => s.id)).toEqual(['claude', 'codex', 'connectors', 'github']);
    expect(await onboarding.finish(ctx, signIns)).toBe('');
    expect((await onboarding.state(ctx, signIns)).done).toBe(true);
    signedIn['codex'] = false;
    await fresh();
    expect((await onboarding.state(ctx, signIns)).done).toBe(false);
  });
});

function t3(): TestCtx {
  return testCtx({ domain: 'agents.example.com', pairHost: '', authMode: 'cloudflare-access', published: '' });
}

// T3's CLI answering `t3 auth <what>` (e.g. 'pairing create') with what it prints.
function answering(ctx: TestCtx, replies: Record<string, { code: number; out: string }>): void {
  ctx.sh.answer = (argv) => {
    const what = argv.slice(2, 4).join(' ');
    const reply = argv[1] === 'auth' ? replies[what] : undefined;
    return reply && { code: reply.code, stdout: reply.out, stderr: '' };
  };
}

const ran = (ctx: TestCtx) => ctx.sh.execs.map((e) => e.argv);

const made = (token = 'tok123') => ({
  code: 0,
  out: JSON.stringify({ id: 'p1', token, expiresAt: '2026-01-01T00:05:00Z' }),
});

describe('pairing', () => {
  test('a browser link is on the cluster domain', async () => {
    const ctx = t3();
    answering(ctx, { 'pairing create': made() });
    const out = await pairing.pair(ctx, 'browser', 'my laptop');
    expect(out).toMatchObject({ available: true, url: 'https://agents.example.com/pair#token=tok123' });
    // word for word the shell line it was: t3 auth pairing create --json --ttl 5m --label 'my laptop' --base-url '...'
    expect(ran(ctx)).toEqual([
      [
        't3',
        'auth',
        'pairing',
        'create',
        '--json',
        '--ttl',
        '5m',
        '--label',
        'my laptop',
        '--base-url',
        'https://agents.example.com',
      ],
    ]);
    expect(ctx.sh.execs[0]?.opts).toMatchObject({ cwd: ctx.env.workspace, timeoutMs: 30_000 });
  });

  test('the app needs a pair host, except on a tailnet', async () => {
    const ctx = t3();
    answering(ctx, { 'pairing create': made() });
    expect((await pairing.pair(ctx, 'app', 'phone')).available).toBe(false);
    expect(ran(ctx)).toEqual([]);
    ctx.env.pairHost = 'sara-t3.example.com';
    const out = await pairing.pair(ctx, 'app', 'phone');
    expect(out).toMatchObject({ url: 'https://sara-t3.example.com/pair#token=tok123' });
    expect(ran(ctx)[0]?.slice(5, 9)).toEqual(['--ttl', '10m', '--label', 'phone']);
    ctx.env.pairHost = '';
    ctx.env.authMode = 'tailscale';
    expect(await pairing.pair(ctx, 'app', 'phone')).toMatchObject({ available: true });
    expect(JSON.stringify(await pairing.pair(ctx, 'app', 'phone'))).toContain('https://agents.example.com/pair#token=');
  });

  test('on NetBird every device pairs at the one name over plain http, with no pair host and no per-device approval', async () => {
    const ctx = t3();
    answering(ctx, { 'pairing create': made() });
    Object.assign(ctx.env, { authMode: 'netbird', domain: 'agents.netbird.example.com', scheme: 'http', pairHost: '' });
    for (const kind of ['app', 'browser'] as const) {
      expect(await pairing.pair(ctx, kind, 'phone')).toMatchObject({
        available: true,
        url: 'http://agents.netbird.example.com/pair#token=tok123',
      });
    }
    ctx.env.agentsPort = '8080';
    expect(await pairing.pair(ctx, 'app', 'laptop')).toMatchObject({
      url: 'http://agents.netbird.example.com:8080/pair#token=tok123',
    });
    expect(ran(ctx).at(-1)?.slice(-2)).toEqual(['--base-url', 'http://agents.netbird.example.com:8080']);
    ctx.env.domain = '';
    expect((await pairing.pair(ctx, 'app', 'phone')).available).toBe(false);
  });

  test("a published T3's links use the hub page's host and the port", async () => {
    const ctx = t3();
    answering(ctx, { 'pairing create': made() });
    ctx.env.published = 't3=7101,browser=7103';
    for (const kind of ['browser', 'app'] as const) {
      expect(await pairing.pair(ctx, kind, 'phone', 'Homebox.Tailnet.ts.net')).toMatchObject({
        url: 'http://homebox.tailnet.ts.net:7101/pair#token=tok123',
      });
    }
    expect(ran(ctx).at(-1)?.slice(-2)).toEqual(['--base-url', 'http://homebox.tailnet.ts.net:7101']);
    for (const bad of ['evil.com:80', 'evil.com/x', 'a b', "x';rm", '']) {
      expect(JSON.stringify(await pairing.pair(ctx, 'browser', '', bad))).toContain('https://agents.example.com/');
    }
    ctx.env.published = '';
    expect(JSON.stringify(await pairing.pair(ctx, 'browser', '', 'homebox'))).toContain('https://agents.example.com/');
  });

  test('on a tailnet, a link on the tailnet address or short name uses the MagicDNS name, so the app says Tailscale', async () => {
    const ctx = t3();
    answering(ctx, { 'pairing create': made() });
    Object.assign(ctx.env, { published: 't3=7101', authMode: 'tailscale', domain: 'homebox.tailnet.ts.net' });
    for (const host of ['100.100.1.2', 'homebox', 'HomeBox']) {
      expect(await pairing.pair(ctx, 'app', 'phone', host)).toMatchObject({
        url: 'http://homebox.tailnet.ts.net:7101/pair#token=tok123',
      });
    }
    for (const host of ['192.168.1.20', '100.128.0.1', 'otherbox']) {
      expect(JSON.stringify(await pairing.pair(ctx, 'app', 'phone', host))).toContain(`http://${host}:7101/`);
    }
    ctx.env.authMode = 'none';
    expect(JSON.stringify(await pairing.pair(ctx, 'app', 'phone', '100.100.1.2'))).toContain(
      'http://100.100.1.2:7101/',
    );
  });

  test("a label is cut to plain words, and T3's own link wins", async () => {
    const ctx = t3();
    answering(ctx, {
      'pairing create': { code: 0, out: `note\n${JSON.stringify({ credential: 'c1', pairUrl: 'https://t3/p#c1' })}` },
    });
    expect(await pairing.pair(ctx, 'browser', "<b>Sara's</b> phone; rm -rf")).toMatchObject({ url: 'https://t3/p#c1' });
    expect(ran(ctx)[0]?.[8]).toBe('bSarasb phone rm -rf');
  });

  test('T3 failing to make a link says so', async () => {
    const ctx = t3();
    answering(ctx, { 'pairing create': { code: 1, out: 'unknown' } });
    expect(await pairing.pair(ctx, 'browser', '')).toEqual({
      available: false,
      reason: 'T3 could not make a pairing link: unknown',
    });
  });

  test('devices are paired sessions only, and revoke checks the session is one', async () => {
    const ctx = t3();
    const sessions = [
      { sessionId: 'd1', subject: 'one-time-token', client: { label: 'phone', ipAddress: '10.0.0.5' } },
      { sessionId: 'b1', subject: 'mcp-client', client: { label: 'companion answer' } },
    ];
    answering(ctx, {
      'session list': { code: 0, out: JSON.stringify(sessions) },
      'session revoke': { code: 0, out: '' },
    });
    expect((await pairing.devices(ctx)).map((d) => d.id)).toEqual(['d1']);
    expect((await pairing.devices(ctx))[0]?.app).toBe('');
    expect(ran(ctx)[0]).toEqual(['t3', 'auth', 'session', 'list', '--json']);
    expect(await pairing.revoke(ctx, 'b1')).toBe(pairing.NO_DEVICE);
    expect(ran(ctx).some((a) => a.includes('revoke'))).toBe(false);
    expect(await pairing.revoke(ctx, 'd1')).toBe('');
    expect(ran(ctx).at(-1)).toEqual(['t3', 'auth', 'session', 'revoke', 'd1']);
  });

  test('T3 refusing a revoke says why; T3 failing to list shows no devices', async () => {
    const ctx = t3();
    const sessions = [{ sessionId: 'd1', subject: 'one-time-token' }];
    answering(ctx, {
      'session list': { code: 0, out: JSON.stringify(sessions) },
      'session revoke': { code: 2, out: 'session is locked' },
    });
    expect(await pairing.revoke(ctx, 'd1')).toBe('T3 refused: session is locked');
    answering(ctx, { 'session list': { code: 1, out: 'T3 is not running' } });
    expect(await pairing.devices(ctx)).toEqual([]);
  });

  test("a browser's T3 sign-in pairs it with a credential made here, and a signed-in browser is left alone", async () => {
    const ctx = t3();
    answering(ctx, { 'pairing create': made('cred-1') });
    const redeemed: string[] = [];
    const session = 't3_session_3773_x=s1';
    const fake = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : input.toString();
      expect(url.startsWith('http://127.0.0.1:3773/')).toBe(true);
      if (url.endsWith('/api/auth/session')) {
        const sent = new Headers(init?.headers).get('cookie') ?? '';
        return Promise.resolve(Response.json({ authenticated: sent === session }));
      }
      redeemed.push(
        (JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { credential: string }).credential,
      );
      return Promise.resolve(Response.json({}, { headers: { 'set-cookie': `${session}; Path=/; HttpOnly` } }));
    }) as typeof fetch;
    const browser = { cookie: '', userAgent: 'Phone/1', ip: '203.0.113.7' };
    expect(await pairing.browserSession(ctx, browser, { fetch: fake })).toEqual([`${session}; Path=/; HttpOnly`]);
    expect(redeemed).toEqual(['cred-1']);
    expect(await pairing.browserSession(ctx, { ...browser, cookie: session }, { fetch: fake })).toEqual([]);
    expect(redeemed).toEqual(['cred-1']);
  });

  test("a browser's T3 sign-in that T3 can't do gives no cookie", async () => {
    const ctx = t3();
    answering(ctx, { 'pairing create': { code: 1, out: 'T3 is not running' } });
    const browser = { cookie: '', userAgent: '', ip: '' };
    expect(
      await pairing.browserSession(ctx, browser, {
        fetch: ((_input: string | URL | Request) => Promise.reject(new Error('down'))) as typeof fetch,
      }),
    ).toEqual([]);
  });

  test('a device says which T3 app it is: the apps hold a bearer token, a browser a cookie', async () => {
    const ctx = t3();
    const session = (id: string, method: string, deviceType: string) => ({
      sessionId: id,
      subject: 'one-time-token',
      method,
      client: { deviceType },
      issuedAt: `2026-01-0${id}`,
    });
    const sessions = [
      session('1', 'bearer-access-token', 'mobile'),
      session('2', 'bearer-access-token', 'desktop'),
      session('3', 'browser-session-cookie', 'mobile'),
      session('4', 'dpop-access-token', 'tablet'),
    ];
    answering(ctx, { 'session list': { code: 0, out: JSON.stringify(sessions) } });
    expect((await pairing.devices(ctx)).map((d) => [d.id, d.app])).toEqual([
      ['4', 'phone'],
      ['3', ''],
      ['2', 'desktop'],
      ['1', 'phone'],
    ]);
  });
});
