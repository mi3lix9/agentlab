// The T3 desktop's addresses, which are not names of ours: over Cloudflare's private network the frontend's (the edge's
// address) and the hub's own, over NetBird this machine's address. Each is the hub's site over plain http, signed in with
// Access's token or the peer's address, and never sent to the HTTPS sign-in or redirected there.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { initLogger } from 'evlog';
import { clearMemoryLogs, createMemoryDrain, readMemoryLogs } from 'evlog/memory';
import { check, keyBytes } from '@agentlab/platform/auth';
import { HUB_WARP_IP } from '@agentlab/platform/cluster';
import { SessionsNetbirdService, SessionsSecretsService } from '#backend/src/features/sessions/index.ts';
import {
  cluster,
  forged,
  GATE_KEY,
  Harness,
  KEY1,
  KEY2,
  signingIn,
  token,
  type Reply,
} from '#tests/backend/support/gate/harness.ts';
import { FakeNetbird, TOKEN } from '#tests/support/netbird.ts';

const EDGE = '10.207.0.2';
const NB = '100.64.1.5'; // this machine's NetBird address
const PEER = '100.64.0.11'; // sara's device
const PORT = 8444;
const STORE = 'gate-frontend-test';

let g: Harness;

beforeAll(() => {
  initLogger({ env: { service: 'gate' }, silent: true, drain: createMemoryDrain({ store: STORE }) });
});

afterAll(() => {
  initLogger({ env: { service: 'gate' } });
});

beforeEach(() => {
  clearMemoryLogs(STORE);
});

afterEach(async () => {
  await g.close();
});

// why the gate's last decision on /verify was what it was, from its wide event
async function why(): Promise<string> {
  await Bun.sleep(0);
  const events = readMemoryLogs({ store: STORE }).filter((e) => e['action'] === 'gate.verify');
  return String((events.at(-1)?.['gate'] as { why?: string } | undefined)?.why ?? '');
}

// Cloudflare private network over private HTTPS, the desktop route on (`flag`), its redirect already on or not (`live`)
async function warp(live: boolean, flag = true, https = true): Promise<void> {
  g = new Harness();
  const data = cluster();
  data.auth.cloudflare = { ...data.auth.cloudflare, https, network: 'private' };
  data.hub = { ...data.hub, t3_frontend_port: 7193, t3_frontend_warp: flag };
  g.write(data);
  const folder = join(g.dir, 'gate-secrets');
  mkdirSync(folder);
  for (const [name, text] of [
    ['oidc-client-id', 'cid'],
    ['oidc-client-secret', 'shh'],
    ['session.key', GATE_KEY],
    ...(live ? [['https-live', 'now']] : []),
  ] as const) {
    writeFileSync(join(folder, name), text);
  }
  await g.use({ oidc: signingIn(folder) });
}

const asked = (
  host: string,
  o: { tok?: string; site?: string | null; proto?: string; cookie?: string; said?: string; uri?: string } = {},
) =>
  g.http('/verify', {
    'X-Forwarded-Host': host,
    'X-Forwarded-Uri': o.uri ?? '/',
    'X-Forwarded-Proto': o.proto ?? 'http',
    'X-Agentlab-Site': o.site === null ? undefined : (o.site ?? 'hub'),
    'Cf-Access-Jwt-Assertion': o.tok,
    'Cf-Access-Authenticated-User-Email': o.said,
    Cookie: o.cookie,
    'Sec-Fetch-Mode': 'navigate',
    Accept: 'text/html',
  });

const refused = (r: Reply): void => {
  expect(r.status).toBe(403);
  expect(r.header('location')).toBe('');
  expect(r.cookies()).toEqual([]);
};

describe.each([
  ['the frontend’s address', EDGE],
  ['the hub’s address', HUB_WARP_IP],
])('Cloudflare private network, %s', (_name, host) => {
  describe.each([
    ['private HTTPS before its redirect is on', false],
    ['private HTTPS with its redirect on', true],
  ])('%s', (_when, live) => {
    test('a person Access signed in on the client gets the hub’s answer, signed, without a redirect', async () => {
      await warp(live);
      const r = await asked(host, { tok: token('sara@example.com') });
      expect(r.status).toBe(200);
      expect([r.header('x-agentlab-user'), r.header('x-agentlab-agent'), r.header('x-agentlab-admin')]).toEqual([
        'sara@example.com',
        'sara',
        '0',
      ]);
      expect(check(keyBytes(GATE_KEY), r.header('x-agentlab-proof'), 'sara@example.com', '0', 'sara')).toBe(true);
    });

    test('an admin is let in as on the hub, and the same token over a WebSocket too', async () => {
      await warp(live);
      const r = await asked(host, { tok: token('boss@example.com') });
      expect([r.status, r.header('x-agentlab-admin')]).toEqual([200, '1']);
      // a browser never follows a redirect on a handshake: it is the token, not the HTTPS rule, that decides
      expect((await asked(host, { tok: token('sara@example.com'), proto: 'ws' })).status).toBe(200);
      expect((await asked(host, { tok: token('sara@example.com'), proto: 'wss' })).status).toBe(200);
    });

    test('never a redirect, with the token or without, whatever the scheme the edge says', async () => {
      await warp(live);
      for (const proto of ['http', 'https', 'ws']) {
        for (const tok of ['', token('sara@example.com')]) {
          const r = await asked(host, { ...(tok && { tok }), proto, uri: '/api/overview' });
          expect([308, 302, 301, 303]).not.toContain(r.status);
          expect(r.header('location')).toBe('');
          expect(r.cookies()).toEqual([]);
        }
      }
    });

    test('without Access’s token it is refused, and says so: no sign-in page, no cookie', async () => {
      await warp(live);
      refused(await asked(host));
      expect(await why()).toContain('no Cf-Access-Jwt-Assertion');
      refused(await asked(host, { proto: 'https' }));
    });

    test('the cookies and email header Access leaves are not a way in, nor is a forged one', async () => {
      await warp(live);
      refused(await asked(host, { cookie: '__Host-agentlab_session=forged; CF_Authorization=nope' }));
      refused(await asked(host, { said: 'boss@example.com' }));
      expect(await why()).toContain('no Cf-Access-Jwt-Assertion');
      // even a genuine token in the cookie alone: the address takes the header Access adds to every request
      refused(await asked(host, { cookie: `CF_Authorization=${token('sara@example.com')}` }));
      refused(await asked(host, { said: 'sara@example.com', cookie: `CF_Authorization=${token('sara@example.com')}` }));
    });

    test('the person is the token’s email, whatever the email header says', async () => {
      await warp(live);
      const r = await asked(host, { tok: token('sara@example.com'), said: 'boss@example.com' });
      expect([r.status, r.header('x-agentlab-user'), r.header('x-agentlab-admin')]).toEqual([
        200,
        'sara@example.com',
        '0',
      ]);
    });

    test.each([
      ['a token signed by another key', () => token('sara@example.com', {}, KEY2.priv, 'k1'), 'bad signature'],
      ['a key the team does not have', () => token('sara@example.com', {}, KEY1.priv, 'k9'), 'unknown signing key'],
      ['another application’s token', () => token('sara@example.com', { aud: ['other'] }), 'wrong audience'],
      [
        'another team’s token',
        () => token('sara@example.com', { iss: 'https://other.cloudflareaccess.com' }),
        'wrong issuer',
      ],
      ['an expired token', () => token('sara@example.com', { exp: Math.trunc(Date.now() / 1000) - 600 }), 'expired'],
      [
        'a token not valid yet',
        () => token('sara@example.com', { nbf: Math.trunc(Date.now() / 1000) + 600 }),
        'not valid yet',
      ],
      ['a token under HS256', () => forged('HS256', 'secret'), 'wrong algorithm'],
      ['a token with no signature', () => forged('none'), 'wrong algorithm'],
      ['a service token with no email', () => token(null), 'no email in token'],
      ['text that is no token', () => 'not.a.jwt', 'malformed token'],
    ])('%s is refused, with its reason', async (_what, make, reason) => {
      await warp(live);
      refused(await asked(host, { tok: make() }));
      expect(await why()).toContain(reason);
    });

    test('someone with no agent and no admin role is refused as unknown', async () => {
      await warp(live);
      refused(await asked(host, { tok: token('stranger@example.com') }));
      expect(await why()).toContain('unknown person');
    });

    test('this address is only the hub’s site: no agent’s tools, no other site, and no site at all', async () => {
      await warp(live);
      const tok = token('sara@example.com');
      for (const site of ['agent', 'coolify', 'published', null]) refused(await asked(host, { tok, site }));
      for (const uri of ['/_agentlab/terminal/', '/_agentlab/files/', '/_agentlab/browser/', '/_agentlab/accounts/']) {
        refused(await asked(host, { tok, site: 'agent', uri }));
      }
      expect((await asked(host, { tok, site: 'hook' })).status).toBe(404); // a webhook that is none: never a person's answer
    });

    test('the names keep their own rules: the main domain over HTTPS still signs in, never by this shortcut', async () => {
      await warp(live);
      const r = await asked('agents.example.com', {
        tok: token('sara@example.com'),
        site: 'agent',
        uri: '/x',
      });
      if (live) expect(r.status).toBe(308);
      else expect(r.status).toBe(200);
      // and a token in the cookie still counts on a name, as it always did
      const byCookie = await asked('agents-hub.example.com', {
        cookie: `CF_Authorization=${token('sara@example.com')}`,
      });
      expect(byCookie.status).toBe(live ? 308 : 200);
    });
  });
});

describe('Cloudflare private network, the route not turned on', () => {
  test.each([
    ['without the flag', false, true],
    ['without private HTTPS', true, false],
  ])('%s, neither address is the gate’s: nothing is served on them', async (_name, flag, https) => {
    await warp(true, flag, https);
    for (const host of [EDGE, HUB_WARP_IP]) {
      refused(await asked(host, { tok: token('sara@example.com') }));
      expect(await why()).toContain('unknown host or site');
    }
  });
});

describe('NetBird, on the machine’s own address', () => {
  async function netbird(): Promise<void> {
    const options = { mode: 'netbird', domain: 'box.netbird.example', hub: '', netbird: { address: NB } } as const;
    g = new Harness(options);
    const data = cluster(options);
    data.auth.ingress = 'netbird';
    data.hub = { ...data.hub, t3_frontend_port: 7193, t3_frontend_https_port: PORT };
    g.write(data);
    const folder = join(g.dir, 'gate-secrets');
    mkdirSync(folder);
    writeFileSync(join(folder, 'session.key'), GATE_KEY);
    writeFileSync(join(folder, 'netbird-token'), `${TOKEN}\n`);
    const fake = new FakeNetbird();
    fake.users = [{ id: 'idp|sara', email: 'sara@example.com' }];
    fake.peers = [{ ip: PEER, user: 'idp|sara' }];
    const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    const secrets = SessionsSecretsService.make(folder);
    const nb = SessionsNetbirdService.make(secrets, logger, { fetch: fake.fetch, now: () => fake.now });
    await g.use({ oidc: signingIn(folder), netbird: nb });
  }

  const onAddress = (host: string, from: string, site: string | null = 'hub') =>
    g.http('/verify', {
      'X-Forwarded-Host': host,
      'X-Forwarded-Uri': '/',
      'X-Agentlab-Site': site ?? undefined,
      'X-Forwarded-For': from,
    });

  test('is the hub’s site for a peer: the peer’s address names the person, as on the shared name', async () => {
    await netbird();
    const r = await onAddress(`${NB}:${PORT}`, PEER);
    expect([r.status, r.header('x-agentlab-user'), r.header('x-agentlab-agent')]).toEqual([
      200,
      'sara@example.com',
      'sara',
    ]);
    expect(check(keyBytes(GATE_KEY), r.header('x-agentlab-proof'), 'sara@example.com', '0', 'sara')).toBe(true);
  });

  test('a stranger on the network, another address, or another site is refused', async () => {
    await netbird();
    expect((await onAddress(`${NB}:${PORT}`, '100.64.0.99')).status).toBe(403); // a peer nobody owns
    expect((await onAddress(`100.64.9.9:${PORT}`, PEER)).status).toBe(403); // not this machine's address
    expect((await onAddress(`${NB}:${PORT}`, PEER, 'agent')).status).toBe(403); // only the hub's site is on it
    expect((await onAddress(`${NB}:${PORT}`, PEER, null)).status).toBe(403); // and only by a site the edge stamps
  });
});
