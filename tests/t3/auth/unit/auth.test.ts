import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { devices, pair, revoke, sessionCookies, signIn } from '#packages/t3/src/auth.ts';
import { inAgent, type Cli, type Exec, type ExecOptions } from '#packages/t3/src/cli.ts';

// T3's CLI as a test gives it: what each `t3 ...` line prints, and every argv run.
function fakeCli(answer: (args: string[]) => Partial<Exec>): Cli & { ran: { argv: string[]; opts: ExecOptions }[] } {
  const ran: { argv: string[]; opts: ExecOptions }[] = [];
  return {
    t3: ['t3'],
    cwd: '/workspace',
    ran,
    exec: (argv, opts = {}) => {
      ran.push({ argv, opts });
      return Promise.resolve({ code: 0, stdout: '', stderr: '', ...answer(argv.slice(1)) });
    },
  };
}

// The failure's tag and why, or 'ok'.
const outcome = <A, E extends { _tag: string; why: string }>(work: Effect.Effect<A, E>) =>
  Effect.runPromise(
    work.pipe(
      Effect.as('ok'),
      Effect.catch((e) => Effect.succeed(`${e._tag}: ${e.why}`)),
    ),
  );

const ASK = { ttl: '5m', label: 'Browser', baseUrl: 'https://agents.example.com' };

describe('pairing links', () => {
  test("one `t3 auth pairing create`, and T3's link, else one on the base URL", async () => {
    const cli = fakeCli(() => ({ stdout: JSON.stringify({ id: 'p1', token: 'tok', expiresAt: 'soon' }) }));
    expect(await Effect.runPromise(pair(cli, ASK))).toEqual({
      url: 'https://agents.example.com/pair#token=tok',
      token: 'tok',
      expires: 'soon',
      id: 'p1',
    });
    expect(cli.ran).toEqual([
      {
        argv: [
          't3',
          'auth',
          'pairing',
          'create',
          '--json',
          '--ttl',
          '5m',
          '--label',
          'Browser',
          '--base-url',
          'https://agents.example.com',
        ],
        opts: { timeoutMs: 30_000, cwd: '/workspace' },
      },
    ]);
    const own = fakeCli(() => ({
      stdout: `warming up\n${JSON.stringify({ credential: 'c', pairUrl: 'https://x/p' })}`,
    }));
    expect((await Effect.runPromise(pair(own, ASK))).url).toBe('https://x/p');
  });

  test('a refusal carries what T3 said; a timeout or a stopped server is unreachable', async () => {
    expect(
      await outcome(
        pair(
          fakeCli(() => ({ code: 1, stderr: 'bad ttl' })),
          ASK,
        ),
      ),
    ).toBe('T3Refused: T3 could not make a pairing link: bad ttl');
    expect(
      await outcome(
        pair(
          fakeCli(() => ({ stdout: '{}' })),
          ASK,
        ),
      ),
    ).toStartWith('T3Refused');
    expect(
      await outcome(
        pair(
          fakeCli(() => ({ code: 124 })),
          ASK,
        ),
      ),
    ).toStartWith('T3Unreachable');
    expect(
      await outcome(
        pair(
          fakeCli(() => ({ code: 1, stderr: 'server not running' })),
          ASK,
        ),
      ),
    ).toStartWith('T3Unreachable');
  });
});

describe('devices', () => {
  const sessions = [
    { sessionId: 'd1', subject: 'one-time-token', issuedAt: '2026-01-01', client: { label: 'laptop' } },
    {
      sessionId: 'd2',
      subject: 'one-time-token',
      issuedAt: '2026-01-02',
      method: 'bearer-access-token',
      client: { deviceType: 'mobile' },
    },
    { sessionId: 'm1', subject: 'mcp-client' },
  ];
  const t3 = (revoked: string[] = []) =>
    fakeCli((args) => {
      if (args.join(' ') === 'auth session list --json') return { stdout: JSON.stringify(sessions) };
      if (args.slice(0, 3).join(' ') === 'auth session revoke') revoked.push(args[3] ?? '');
      return {};
    });

  test('only sessions from pairing links, newest first', async () => {
    const got = await Effect.runPromise(devices(t3()));
    expect(got.map((d) => [d.id, d.label, d.app])).toEqual([
      ['d2', '', 'phone'],
      ['d1', 'laptop', ''],
    ]);
  });

  test("a device is revoked by its session; T3's other sessions never are", async () => {
    const revoked: string[] = [];
    const cli = t3(revoked);
    expect(await outcome(revoke(cli, 'd1'))).toBe('ok');
    expect(cli.ran.at(-1)?.argv).toEqual(['t3', 'auth', 'session', 'revoke', 'd1']);
    expect(await outcome(revoke(cli, 'm1'))).toStartWith('NoDevice');
    expect(revoked).toEqual(['d1']);
  });

  test('a listing that is not JSON is a refusal', async () => {
    expect(await outcome(devices(fakeCli(() => ({ stdout: 'Usage: t3 auth' }))))).toStartWith('T3Refused');
  });
});

describe('where T3 is run', () => {
  test("the agent's T3 runs from its workspace, the running server's own binary", async () => {
    const seen: { argv: string[]; opts: ExecOptions }[] = [];
    const cli = inAgent({
      home: '/opt/ha/home/.t3',
      workspace: '/opt/ha/workspace',
      exec: (argv, opts = {}) => {
        seen.push({ argv, opts });
        return Promise.resolve({ code: 0, stdout: JSON.stringify({ token: 't' }), stderr: '' });
      },
    });
    expect(cli.t3).toEqual(['t3']); // no running server of a known version: the t3 on its PATH
    await Effect.runPromise(pair(cli, ASK));
    expect(seen[0]?.opts.cwd).toBe('/opt/ha/workspace');
    expect(seen[0]?.argv.slice(0, 3)).toEqual(['t3', 'auth', 'pairing']);
  });
});

// A T3 that takes one session cookie and one single-use credential, as the real one does.
const COOKIE = 't3_session_3773_abc';
let credentials = new Set<string>();
let redeemed: { ua: string; ip: string }[] = [];
let server: ReturnType<typeof Bun.serve>;
let base = '';

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/auth/session') {
        const ok = (req.headers.get('cookie') ?? '').split('; ').includes(`${COOKIE}=good`);
        return Response.json({ authenticated: ok, auth: { sessionCookieName: COOKIE } });
      }
      if (url.pathname === '/api/auth/browser-session' && req.method === 'POST') {
        const { credential } = (await req.json()) as { credential: string };
        if (!credentials.delete(credential)) return Response.json({ reason: 'invalid_credential' }, { status: 401 });
        redeemed.push({ ua: req.headers.get('user-agent') ?? '', ip: req.headers.get('x-forwarded-for') ?? '' });
        return Response.json(
          { authenticated: true },
          { headers: { 'set-cookie': `${COOKIE}=good; Path=/; HttpOnly; SameSite=Lax` } },
        );
      }
      return new Response('no', { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));

beforeEach(() => {
  credentials = new Set(['ONE']);
  redeemed = [];
});

const browser = (cookie: string) => ({ cookie, userAgent: 'Phone/1', ip: '203.0.113.7' });
const one = () => Promise.resolve('ONE');

describe('T3 browser sign-in', () => {
  test('only T3 session cookies are passed on', () => {
    expect(sessionCookies('agentlab_view=a; t3_session_3773_abc=x; __Host-agentlab_session=s; t3_session_1_z=y')).toBe(
      't3_session_3773_abc=x; t3_session_1_z=y',
    );
    expect(sessionCookies('')).toBe('');
  });

  test('a signed-in browser is left as it is: no pairing made', async () => {
    let minted = 0;
    const out = await Effect.runPromise(
      signIn(base, browser(`other=1; ${COOKIE}=good`), () => {
        minted += 1;
        return Promise.resolve('ONE');
      }),
    );
    expect(out).toEqual([]);
    expect(minted).toBe(0);
  });

  test('a browser without a session is paired on the way, as itself, and is signed in after', async () => {
    const out = await Effect.runPromise(signIn(base, browser(`${COOKIE}=expired`), one));
    expect(out).toEqual([`${COOKIE}=good; Path=/; HttpOnly; SameSite=Lax`]);
    expect(redeemed).toEqual([{ ua: 'Phone/1', ip: '203.0.113.7' }]);
    expect(await Effect.runPromise(signIn(base, browser(`${COOKIE}=good`), one))).toEqual([]);
  });

  test('a credential works once', async () => {
    await Effect.runPromise(signIn(base, browser(''), one));
    expect(await outcome(signIn(base, browser(''), one))).toBe('T3Refused: T3 refused the pairing (401)');
  });

  test('a mint that fails is the failure, and nothing is redeemed', async () => {
    const out = await outcome(signIn(base, browser(''), () => Promise.reject(new Error('not available'))));
    expect(out).toBe('T3Refused: mint a credential: not available');
    expect(redeemed).toEqual([]);
  });

  test('a T3 that cannot be reached is unreachable, so the caller opens it plainly', async () => {
    expect(await outcome(signIn('http://127.0.0.1:1', browser(`${COOKIE}=x`), one))).toStartWith('T3Unreachable');
  });
});
