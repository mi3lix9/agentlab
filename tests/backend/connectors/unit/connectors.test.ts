import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { shQuote } from '#backend/src/core/shell.ts';
import * as codeservice from '#backend/src/features/connectors/utils/codeservice.ts';
import * as connectors from '#backend/src/features/connectors/utils/connectors.ts';
import { act } from '#backend/src/features/sign-ins/utils/actions.ts';
import { cardOf } from '#backend/src/features/sign-ins/utils/card.ts';
import { page } from '#backend/src/features/sign-ins/utils/page.ts';
import { SignIns } from '#backend/src/features/sign-ins/utils/signin.ts';
import { health } from '#backend/src/features/code-index/utils/job.ts';
import { summary as summaryOf } from '#backend/src/features/agents/utils/summary.ts';
import { testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';

function home(): TestCtx {
  const ctx = testCtx();
  mkdirSync(dirname(ctx.paths.codexConfig), { recursive: true });
  return ctx;
}

// An MCP server answering with the status `answer` gives each Authorization header; the calls it got.
function withServer(ctx: TestCtx, answer: (auth: string) => number) {
  const calls: { url: string; auth: string }[] = [];
  ctx.fetch = (input, init) => {
    const auth = new Headers(init?.headers).get('Authorization') ?? '';
    calls.push({ url: input instanceof Request ? input.url : input.toString(), auth });
    return Promise.resolve(new Response('{}', { status: answer(auth) }));
  };
  const logged: string[] = [];
  const keep = (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  };
  ctx.log = { info: keep, warn: keep, error: keep };
  return Object.assign(ctx, { calls, logged });
}

// mcp-remote's token file for a server's address: signed in.
function signIn(ctx: TestCtx, url: string): string {
  const folder = join(ctx.paths.mcpAuth, 'mcp-remote-0.1');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${createHash('md5').update(url).digest('hex')}_tokens.json`), '{}');
  return folder;
}

function codex(ctx: TestCtx): Record<string, unknown> {
  return Bun.TOML.parse(readFileSync(ctx.paths.codexConfig, 'utf8')) as Record<string, unknown>;
}

function servers(ctx: TestCtx): Record<string, Record<string, unknown>> {
  return codex(ctx)['mcp_servers'] as Record<string, Record<string, unknown>>;
}

describe('connectors', () => {
  test('the catalogue has Axiom and PostHog, every entry on https', () => {
    expect(connectors.CATALOG['axiom']?.url).toBe('https://mcp.axiom.co/mcp');
    expect(connectors.CATALOG['posthog']?.url).toBe('https://mcp.posthog.com/mcp');
    expect(Object.values(connectors.CATALOG).every((c) => c.url.startsWith('https://'))).toBe(true);
  });

  test('shared and token servers render a Codex config Codex can read, keeping what else is there', async () => {
    const ctx = home();
    writeFileSync(ctx.paths.codexConfig, 'model = "gpt"\n\n[mcp_servers.playwright]\ncommand = "x"\n');
    signIn(ctx, connectors.CATALOG['linear']?.url ?? '');
    await connectors.addShared(ctx, 'linear', connectors.CATALOG['linear']?.url ?? '');
    await connectors.registerToken(ctx, 'github', connectors.GITHUB_MCP, 'Bearer t0k', '@me');
    expect(codex(ctx)['model']).toBe('gpt');
    expect(servers(ctx)['playwright']?.['command']).toBe('x');
    const helper = `sh ${ctx.paths.connectorHeaders} 'https://mcp.linear.app/mcp'`;
    expect(servers(ctx)['linear']).toEqual({
      url: 'https://mcp.linear.app/mcp',
      http_headers_helper: helper,
      startup_timeout_sec: 60,
    });
    const claude = JSON.stringify({ type: 'http', url: 'https://mcp.linear.app/mcp', headersHelper: helper });
    expect(ctx.sh.ran).toContain(`claude mcp add-json linear ${shQuote(claude)} -s user`);
    expect(servers(ctx)['github']?.['http_headers']).toEqual({ Authorization: 'Bearer t0k' });
    expect(ctx.sh.ran).toContain(
      `claude mcp add-json github '${JSON.stringify({ type: 'http', url: connectors.GITHUB_MCP, headers: { Authorization: 'Bearer t0k' } })}' -s user`,
    );
  });

  test('the block is replaced, not repeated', async () => {
    const ctx = home();
    signIn(ctx, connectors.CATALOG['sentry']?.url ?? '');
    signIn(ctx, connectors.CATALOG['notion']?.url ?? '');
    await connectors.addShared(ctx, 'sentry', connectors.CATALOG['sentry']?.url ?? '');
    await connectors.addShared(ctx, 'notion', connectors.CATALOG['notion']?.url ?? '');
    await connectors.unregister(ctx, 'sentry');
    const text = readFileSync(ctx.paths.codexConfig, 'utf8');
    expect(text.split('# BEGIN agent-connections')).toHaveLength(2);
    expect(text).toContain('mcp_servers.notion');
    expect(text).not.toContain('mcp_servers.sentry');
  });

  test("the catalogue comes first, then the owner's own", async () => {
    const ctx = home();
    await connectors.addShared(ctx, 'myserver', 'https://mcp.example.com/mcp');
    const listed = connectors.servers(ctx);
    expect(Object.keys(listed).slice(0, Object.keys(connectors.CATALOG).length)).toEqual(
      Object.keys(connectors.CATALOG),
    );
    expect(listed['myserver']).toEqual({
      name: 'myserver',
      url: 'https://mcp.example.com/mcp',
      what: 'mcp.example.com',
      added: true,
    });
    expect(listed['linear']?.added).toBe(false);
  });

  test.each([
    ['Bad', 'https://x'],
    ['playwright', 'https://x'],
    ['linear', 'https://x'],
    ['code', 'https://mcp.example.com/mcp'],
    ['docket', 'https://mcp.example.com/mcp'],
    ['ok-name', 'http://insecure'],
  ])('adding %p at %p is refused', async (name, url) => {
    expect(await connectors.addCustom(home(), name, url)).not.toBe('');
  });

  test('signed in follows the shared token file, and removing drops it', async () => {
    const ctx = home();
    const url = connectors.CATALOG['axiom']?.url ?? '';
    await connectors.addShared(ctx, 'axiom', url);
    expect(connectors.signedIn(ctx, 'axiom')).toBe(false);
    const folder = join(ctx.paths.mcpAuth, 'mcp-remote-0.1');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${createHash('md5').update(url).digest('hex')}_tokens.json`), '{}');
    expect(connectors.signedIn(ctx, 'axiom')).toBe(true);
    await connectors.remove(ctx, 'axiom');
    expect(readdirSync(folder)).toEqual([]);
  });

  test("the sign-in link is the authorize address, not the auth server's", async () => {
    const ctx = home();
    await connectors.addShared(ctx, 'posthog', connectors.CATALOG['posthog']?.url ?? '');
    const link = 'https://oauth.posthog.com/oauth/authorize/?response_type=code&client_id=x';
    ctx.sessions.screens.set(
      'mcp-posthog',
      `Discovered authorization server: https://oauth.posthog.com\nPlease authorize this client by visiting:\n${link}`,
    );
    expect((await connectors.loginState(ctx, 'posthog')).url).toBe(link);
  });

  test('once the address is pasted, the sign-in stays finished and ready, and keeps the link it showed', async () => {
    const ctx = home();
    const url = connectors.CATALOG['axiom']?.url ?? '';
    await connectors.addShared(ctx, 'axiom', url);
    await connectors.startLogin(ctx, 'axiom');
    const link = 'https://mcp.axiom.co/authorize?response_type=code&client_id=x';
    ctx.sessions.screens.set('mcp-axiom', `Please authorize this client by visiting:\n${link}`);
    expect(await connectors.loginState(ctx, 'axiom')).toMatchObject({ url: link, finished: false, ok: false });
    // the callback lands: mcp-remote keeps the token, then logs on until the link has scrolled away
    const folder = join(ctx.paths.mcpAuth, 'mcp-remote-0.1');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${createHash('md5').update(url).digest('hex')}_tokens.json`), '{}');
    ctx.sessions.screens.set('mcp-axiom', 'Connected to remote server\nProxy established successfully');
    expect(await connectors.loginState(ctx, 'axiom')).toMatchObject({
      active: false, // its session is still open, but the sign-in is done
      url: link,
      finished: true,
      ok: true,
    });
    expect(ctx.logins.phase('mcp-axiom')).toBe('finished');
    const shown = (await page(ctx, new SignIns(ctx), [], () => 'ok')).connectors.find((c) => c.key === 'axiom');
    expect(shown).toMatchObject({ ready: true, flow: { finished: true, ok: true } });
    await ctx.logins.stop('mcp-axiom');
    expect((await connectors.loginState(ctx, 'axiom')).url).toBe('');
  });

  test('a connector whose sign-in the keeper found turned down is not ready and needs sign-in, on the page and the card', async () => {
    const ctx = home();
    const url = connectors.CATALOG['axiom']?.url ?? '';
    await connectors.addShared(ctx, 'axiom', url);
    const folder = join(ctx.paths.mcpAuth, 'mcp-remote-0.1');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${createHash('md5').update(url).digest('hex')}_tokens.json`), '{}');
    const shown = async (state: 'ok' | 'needs_signin') =>
      (await page(ctx, new SignIns(ctx), [], () => state)).connectors.find((c) => c.key === 'axiom');
    expect(await shown('ok')).toMatchObject({ ready: true });
    expect((await shown('ok'))?.needsSignin).toBeUndefined();
    expect(await shown('needs_signin')).toMatchObject({ ready: false, needsSignin: true });
    const card = await cardOf(ctx, new SignIns(ctx), () => 'needs_signin');
    expect(card.connectors['axiom']).toMatchObject({ added: true, needsSignin: true });
  });

  test('a sign-in whose screen says it finished is not under way, though its session is still open', async () => {
    const ctx = home();
    await connectors.addShared(ctx, 'axiom', connectors.CATALOG['axiom']?.url ?? '');
    await connectors.startLogin(ctx, 'axiom');
    expect(await connectors.loginState(ctx, 'axiom')).toMatchObject({ active: true, finished: false });
    ctx.sessions.screens.set('mcp-axiom', 'Error\n[login finished]');
    expect(await ctx.logins.sessions.active('mcp-axiom')).toBe(true);
    expect(await connectors.loginState(ctx, 'axiom')).toMatchObject({ active: false, finished: true, ok: false });
    const shown = (await page(ctx, new SignIns(ctx), [], () => 'ok')).connectors.find((c) => c.key === 'axiom');
    expect(shown).toMatchObject({ ready: false, flow: { active: false, finished: true, ok: false } });
  });

  describe('one sign-in attempt at a time', () => {
    const url = connectors.CATALOG['axiom']?.url ?? '';
    const key = createHash('md5').update(url).digest('hex');
    // the files mcp-remote leaves in its folder: the attempts' verifiers and discovery, the client and the tokens
    const leftOver = (ctx: TestCtx, ages: Record<string, number> = {}) => {
      const folder = join(ctx.paths.mcpAuth, 'mcp-remote-0.1');
      mkdirSync(folder, { recursive: true });
      for (const name of ['code_verifier_a.txt', 'discovery_state_a.json', 'code_verifier_b.txt', 'client_info.json']) {
        const file = join(folder, `${key}_${name}`);
        writeFileSync(file, 'x');
        const at = (Date.now() - (ages[name] ?? 0)) / 1000;
        utimesSync(file, at, at);
      }
      return folder;
    };

    test('a connector is kept signed out, and Claude and Codex learn it only once it is signed in', async () => {
      const ctx = home();
      expect(await connectors.addShared(ctx, 'axiom', url)).toEqual({ ok: true, out: '' });
      expect(connectors.load(ctx)['axiom']).toEqual({ url, shared: true });
      expect(ctx.sh.ran).toEqual([]);
      expect(readFileSync(ctx.paths.codexConfig, 'utf8')).not.toContain('axiom');
      signIn(ctx, url);
      await connectors.finishLogin(ctx, 'axiom');
      expect(connectors.load(ctx)['axiom']?.command).toBe(ctx.paths.connectorHeaders);
      expect(servers(ctx)['axiom']?.['url']).toBe(url);
      expect(ctx.sh.ran.filter((c) => c.includes('add-json axiom'))).toHaveLength(1);
      await connectors.finishLogin(ctx, 'axiom'); // again: nothing more
      expect(ctx.sh.ran.filter((c) => c.includes('add-json axiom'))).toHaveLength(1);
    });

    test('a sign-in still pending is reused: a second tap or a reload starts nothing', async () => {
      const ctx = home();
      await connectors.addShared(ctx, 'axiom', url);
      const folder = leftOver(ctx);
      expect(await connectors.startLogin(ctx, 'axiom')).toBe(true);
      expect(readdirSync(folder)).toEqual([`${key}_client_info.json`]); // the attempt before it is cleared
      ctx.sessions.screens.set(
        'mcp-axiom',
        'Please authorize this client by visiting:\nhttps://x/authorize?response_type=code',
      );
      writeFileSync(join(folder, `${key}_code_verifier_c.txt`), 'x'); // this attempt's own
      expect(await connectors.startLogin(ctx, 'axiom')).toBe(false);
      expect(await connectors.startLogin(ctx, 'axiom')).toBe(false);
      expect(ctx.sessions.calls.filter((c) => c[0] === 'start')).toHaveLength(1);
      expect(readdirSync(folder)).toContain(`${key}_code_verifier_c.txt`);
      // it ended without success: the next tap is a new attempt
      ctx.sessions.screens.set('mcp-axiom', 'Error\n[login finished]');
      expect(await connectors.startLogin(ctx, 'axiom')).toBe(true);
      expect(readdirSync(folder)).toEqual([`${key}_client_info.json`]);
    });

    test('a finished sign-in clears its attempts and keeps the tokens and the client', async () => {
      const ctx = home();
      await connectors.addShared(ctx, 'axiom', url);
      const folder = leftOver(ctx);
      signIn(ctx, url);
      ctx.sessions.screens.set('mcp-axiom', 'Connected');
      expect(await connectors.loginState(ctx, 'axiom')).toMatchObject({ ok: true, finished: true });
      expect(readdirSync(folder).sort()).toEqual([`${key}_client_info.json`, `${key}_tokens.json`]);
      expect(connectors.load(ctx)['axiom']?.command).toBe(ctx.paths.connectorHeaders);
    });

    test('at start, the attempts left over for more than 10 minutes are cleared, newer ones kept', async () => {
      const ctx = home();
      connectors.save(ctx, { axiom: { url, shared: true } });
      const folder = leftOver(ctx, {
        'code_verifier_a.txt': 11 * 60_000,
        'discovery_state_a.json': 11 * 60_000,
        'client_info.json': 99 * 60_000,
      });
      await connectors.migrate(ctx);
      expect(readdirSync(folder).sort()).toEqual([`${key}_client_info.json`, `${key}_code_verifier_b.txt`]);
    });

    test('a signed-out connector registered before is dropped from Claude and Codex, its sign-in left to the page', async () => {
      const ctx = home();
      connectors.save(ctx, { axiom: { url, shared: true, command: ctx.paths.mcpRemote } });
      await connectors.migrate(ctx);
      expect(ctx.sh.ran).toContain('claude mcp remove axiom -s user');
      expect(connectors.load(ctx)['axiom']).toEqual({ url, shared: true });
      expect(readFileSync(ctx.paths.codexConfig, 'utf8')).not.toContain('axiom');
    });
  });

  test("shared connectors with a mcp-remote per chat move to the header script, once, an SSE server's stays", async () => {
    const ctx = home();
    const sse = 'https://mcp.example.com/sse';
    signIn(ctx, 'https://mcp.linear.app/mcp');
    signIn(ctx, sse);
    connectors.save(ctx, {
      linear: { url: 'https://mcp.linear.app/mcp', shared: true, command: ctx.paths.mcpRemote },
      older: { url: sse, shared: true, command: ctx.paths.mcpRemote },
      gh: { url: 'u', header: 'h' },
    });
    await connectors.migrate(ctx);
    expect(connectors.load(ctx)['linear']?.command).toBe(ctx.paths.connectorHeaders);
    expect(ctx.sh.ran.some((c) => c.includes('mcp add-json linear') && c.includes('headersHelper'))).toBe(true);
    expect(servers(ctx)['older']).toMatchObject({ command: ctx.paths.mcpRemote, args: [sse] });
    expect(ctx.sh.ran.some((c) => c.includes('older'))).toBe(false);
    // Codex's own sign-in, which would win over the script, is cleared (its config has the connector by then)
    expect(ctx.sh.ran.filter((c) => c.includes('logout'))).toEqual([
      `codex -c mcp_oauth_credentials_store='"file"' mcp logout linear`,
    ]);
    ctx.sh.ran = [];
    await connectors.migrate(ctx);
    expect(ctx.sh.ran).toEqual([]);
  });

  test('connectors from before the shared sign-in are signed out and become shared', async () => {
    const ctx = home();
    connectors.save(ctx, { sentry: { url: 'https://mcp.sentry.dev/mcp', oauth: true } });
    await connectors.migrate(ctx);
    expect(ctx.sh.ran).toContain('claude mcp logout sentry');
    expect(connectors.load(ctx)['sentry']).toEqual({ url: 'https://mcp.sentry.dev/mcp', shared: true }); // signed out: not registered
  });

  test.each([
    ['https://mcp.example.com/mcp', true],
    ['https://203.0.113.5/mcp', true],
    ['http://192.168.1.20:8000/mcp', true],
    ['http://10.1.2.3:8000/mcp', true],
    ['http://172.20.0.9/mcp', true],
    ['http://100.101.102.103:8000/mcp', true],
    ['http://[fd7a:115c:a1e0::1]:8000/mcp', true],
    ['http://mcp.example.com/mcp', false],
    ['http://203.0.113.5/mcp', false],
    ['http://127.0.0.1:8000/mcp', false],
    ['http://localhost:8000/mcp', false],
    ['http://169.254.169.254/latest', false],
    ['http://172.32.0.1/mcp', false],
    ['http://100.128.0.1/mcp', false],
    ['http://[::1]:8000/mcp', false],
    ['http://0.0.0.0:8000/mcp', false],
    ['http://192.168.1.20.example.com/mcp', false],
    ['ftp://192.168.1.20/mcp', false],
    ['https://mcp.example.com/a b', false],
  ])('the address %p is allowed: %p', (url, allowed) => {
    expect(connectors.addressAllowed(url)).toBe(allowed);
  });

  test('plain http to a public address is refused before anything is called', async () => {
    const ctx = withServer(home(), () => 200);
    expect(await connectors.addCustom(ctx, 'laptop', 'http://mcp.example.com/mcp', 's3cret')).toContain('private');
    expect(ctx.calls).toEqual([]);
    expect(connectors.load(ctx)).toEqual({});
  });

  test('a token connector is checked with its token, registered for Claude, Codex and code mode, and listed', async () => {
    const ctx = withServer(home(), (auth) => (auth === 'Bearer s3cret-token' ? 200 : 401));
    const url = 'https://laptop.example.com/mcp';
    expect(await connectors.addCustom(ctx, 'laptop', url, 's3cret-token')).toBe('');
    expect(ctx.calls).toEqual([{ url, auth: 'Bearer s3cret-token' }]);
    expect(connectors.load(ctx)['laptop']).toEqual({ url, header: 'Bearer s3cret-token', who: '' });
    expect(servers(ctx)['laptop']?.['http_headers']).toEqual({ Authorization: 'Bearer s3cret-token' });
    expect(ctx.sh.ran.some((c) => c.startsWith('claude mcp add-json laptop') && c.includes('"type":"http"'))).toBe(
      true,
    );
    expect(ctx.sessions.calls).toEqual([]); // no sign-in
    expect(codeservice.specs(ctx)['laptop']?.env).toEqual({ CODE_MODE_AUTH: 'Bearer s3cret-token' });
    expect(connectors.servers(ctx)['laptop']).toEqual({
      name: 'laptop',
      url,
      what: 'laptop.example.com',
      added: true,
      token: true,
    });
    expect(connectors.connected(ctx, 'laptop')).toBe(true);
  });

  test('a pasted Bearer prefix is dropped, and a private http address takes a token too', async () => {
    const ctx = withServer(home(), (auth) => (auth === 'Bearer abc' ? 200 : 401));
    expect(await connectors.addCustom(ctx, 'desk', 'http://192.168.1.20:8000/mcp', 'Bearer abc')).toBe('');
    expect(connectors.load(ctx)['desk']?.header).toBe('Bearer abc');
  });

  test('a refused token or a silent address adds nothing', async () => {
    const refused = withServer(home(), () => 401);
    expect(await connectors.addCustom(refused, 'laptop', 'https://laptop.example.com/mcp', 'nope')).toContain(
      'turned the token down',
    );
    expect(connectors.load(refused)).toEqual({});
    const silent = home();
    expect(await connectors.addCustom(silent, 'laptop', 'https://laptop.example.com/mcp', 'tok')).toContain(
      'Nothing answers',
    );
    expect(connectors.load(silent)).toEqual({});
    expect(await connectors.addCustom(silent, 'laptop', 'https://laptop.example.com/mcp', 'two words')).toContain(
      'no spaces',
    );
  });

  test("a failed registration never echoes the token, and doesn't keep it", async () => {
    const ctx = withServer(home(), () => 200);
    ctx.sh.replies.set('claude mcp add-json', { code: 1, out: 'bad config {"Authorization":"Bearer s3cret-token"}' });
    const said = await connectors.addCustom(ctx, 'laptop', 'https://laptop.example.com/mcp', 's3cret-token');
    expect(said).toStartWith('Could not add laptop');
    expect(said).not.toContain('s3cret-token');
    expect(connectors.load(ctx)).toEqual({});
  });

  test.each([
    [200, 'ok'],
    [202, 'ok'],
    [401, 'refused'],
    [403, 'refused'],
    [502, 'offline'],
    [503, 'offline'],
    [504, 'offline'],
    [400, { status: 400 }],
    [404, { status: 404 }],
    [405, { status: 405 }],
    [406, { status: 406 }],
    [500, { status: 500 }],
  ] as const)('a server answering %p is %p', async (status, said) => {
    expect(
      await connectors.reach(
        withServer(home(), () => status),
        'https://x.example.com/mcp',
        'Bearer t',
      ),
    ).toEqual(said);
  });

  test('a token server answering an error status is told its status, and nothing is added', async () => {
    const ctx = withServer(home(), () => 406);
    const said = await connectors.addCustom(ctx, 'laptop', 'https://laptop.example.com/mcp', 'x'.repeat(12));
    expect(said).toBe('The server answered 406, not as an MCP server: check the address ends in /mcp.');
    expect(connectors.load(ctx)).toEqual({});
  });

  test('a token server answering 202 is added', async () => {
    const ctx = withServer(home(), () => 202);
    expect(await connectors.addCustom(ctx, 'laptop', 'https://laptop.example.com/mcp', 'x'.repeat(12))).toBe('');
    expect(connectors.load(ctx)['laptop']).toBeDefined();
  });

  test('an address nothing listens on is offline', async () => {
    expect(await connectors.reach(home(), 'https://x.example.com/mcp', 'Bearer t')).toBe('offline');
  });

  test('the page shows a token connector ready, or offline, and never its token', async () => {
    let status = 200;
    const ctx = withServer(home(), () => status);
    await connectors.addCustom(ctx, 'laptop', 'https://laptop.example.com/mcp', 's3cret-token');
    const shown = async () => {
      const p = await page(ctx, new SignIns(ctx), [], () => 'ok');
      expect(JSON.stringify(p)).not.toContain('s3cret-token');
      return p.connectors.find((c) => c.key === 'laptop');
    };
    expect(await shown()).toEqual({
      key: 'laptop',
      name: 'laptop',
      what: 'laptop.example.com',
      added: true,
      custom: true,
      ready: true,
      token: true,
      offline: false,
    });
    status = 502;
    expect(await shown()).toMatchObject({ ready: false, offline: true });
    status = 401;
    expect(await shown()).toMatchObject({ ready: false, offline: false });
    const card = await cardOf(ctx, new SignIns(ctx), () => 'ok');
    const summary = await summaryOf(ctx, { ...card, codeIndex: await health(ctx, undefined) });
    expect(summary.connectors['laptop']).toEqual({ name: 'laptop', added: true, signedIn: true });
    expect(JSON.stringify(summary)).not.toContain('s3cret-token');
    expect(ctx.logged.join('\n')).not.toContain('s3cret-token');
  });

  test('Disconnect drops the connector and its token everywhere', async () => {
    const ctx = withServer(home(), () => 200);
    await connectors.addCustom(ctx, 'laptop', 'https://laptop.example.com/mcp', 's3cret-token');
    expect(await act(ctx, new SignIns(ctx), { action: 'mcp-remove', p: 'laptop' })).toBe('');
    expect(connectors.load(ctx)).toEqual({});
    expect(readFileSync(ctx.paths.mcpStore, 'utf8')).not.toContain('s3cret-token');
    expect(readFileSync(ctx.paths.codexConfig, 'utf8')).not.toContain('s3cret-token');
    expect(ctx.sh.ran).toContain('claude mcp remove laptop -s user');
    expect(connectors.servers(ctx)['laptop']).toBeUndefined();
    expect(codeservice.specs(ctx)['laptop']).toBeUndefined();
  });

  test("GitHub's token connector keeps its own row", async () => {
    const ctx = home();
    await connectors.registerToken(ctx, 'github', connectors.GITHUB_MCP, 'Bearer t0k', '@me');
    expect(connectors.servers(ctx)['github']).toBeUndefined();
    expect(connectors.connected(ctx, 'github')).toBe(false);
  });

  test('the store keeps the tokens private and the JSON the Python app wrote', () => {
    const ctx = home();
    const store = { linear: { url: 'https://mcp.linear.app/mcp', header: 'Bearer é' } };
    connectors.save(ctx, store);
    expect(JSON.parse(readFileSync(ctx.paths.mcpStore, 'utf8'))).toEqual(store);
    expect(readFileSync(ctx.paths.mcpStore, 'utf8')).toBe(JSON.stringify(store, null, 1));
    expect(statSync(ctx.paths.mcpStore).mode & 0o777).toBe(0o600);
    expect(connectors.load(ctx)).toEqual(store);
  });
});
