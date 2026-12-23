// The gate end to end: pass 1 (/verify) and pass 2 (pages). Ported from gate/tests/test_gate.py.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createPublicKey } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readCluster } from '@agentlab/platform/cluster';
import { check, keyBytes, proof, TTL_MS } from '@agentlab/platform/auth';
import { fromEnv } from '#backend/src/entry/gate.ts';
import {
  Config,
  hostOf,
  portOf,
  parseRange,
  safeNext,
  SessionsEdgeService,
  SessionsOidcService,
  SessionsTokensService,
  USE_WINDOW_MS,
} from '#backend/src/features/sessions/index.ts';
import {
  cluster,
  COOLIFY,
  DOMAIN,
  forged,
  GATE_KEY,
  Harness,
  HUB,
  KEY1,
  KEY2,
  quiet,
  signingIn,
  token,
} from '#tests/backend/support/gate/harness.ts';
import { REPO } from '#tests/support/repo.ts';

let g: Harness;
let open: Harness | undefined; // the harness this test made, if it made one
const fresh = (o?: ConstructorParameters<typeof Harness>[0]): void => {
  g = new Harness(o);
  open = g;
};
// A gate where `auth.admin_open_agents` is on (the harness's default is off, as cluster.json's is).
const adminOpens = async (): Promise<void> => {
  await open?.close();
  fresh({ adminOpen: true });
};
afterEach(async () => {
  await open?.close();
  open = undefined;
});

describe('cloudflare-access', () => {
  beforeEach(() => {
    fresh();
  });

  test('the owner gets their own agent', async () => {
    const r = await g.verify({ tok: token() });
    expect(r.status).toBe(200);
    expect(r.header('x-agentlab-user')).toBe('sara@example.com');
    expect(r.header('x-agentlab-admin')).toBe('0');
    expect(r.header('x-agentlab-agent')).toBe('sara');
  });

  test('each person gets their own', async () => {
    expect(await g.agentOf(g.verify({ tok: token('omar@example.com') }))).toBe('omar');
  });

  test("a Cloudflare One client session's token works the same", async () => {
    const tok = token('sara@example.com', {
      device_id: '3f1c-device',
      identity_nonce: 'n0nce',
      type: 'app',
      country: 'SA',
      warp: true,
    });
    const r = await g.verify({ tok });
    expect([r.status, r.header('x-agentlab-user'), r.header('x-agentlab-agent')]).toEqual([
      200,
      'sara@example.com',
      'sara',
    ]);
  });

  test('no agent gets the gate', async () => {
    expect(await g.agentOf(g.verify({ tok: token('new@example.com') }))).toBe('gate');
  });

  test("an admin's view cookie", async () => {
    await adminOpens();
    const r = await g.verify({ tok: token('admin@example.com'), view: 'sara' });
    expect(r.header('x-agentlab-admin')).toBe('1');
    expect(r.header('x-agentlab-agent')).toBe('sara');
    expect(await g.agentOf(g.verify({ tok: token('admin@example.com') }))).toBe('admin');
    expect(await g.agentOf(g.verify({ tok: token('admin@example.com'), view: 'ghost' }))).toBe('admin');
    expect(await g.agentOf(g.verify({ tok: token('boss@example.com') }))).toBe('gate');
  });

  test("a non-admin's view cookie for someone else is ignored", async () => {
    expect(await g.agentOf(g.verify({ tok: token(), view: 'omar' }))).toBe('sara');
  });

  test("Cloudflare's email header must match the token", async () => {
    expect((await g.verify({ tok: token('omar@example.com'), said: 'sara@example.com' })).status).toBe(403);
    expect(await g.agentOf(g.verify({ tok: token(), said: 'SARA@example.com' }))).toBe('sara');
    expect(await g.agentOf(g.verify({ tok: token('Sara@Example.com') }))).toBe('sara');
  });

  test('the hub: agent owners and admins', async () => {
    expect(await g.agentOf(g.verify({ host: HUB, tok: token() }))).toBe('sara');
    expect((await g.verify({ host: HUB, tok: token('new@example.com') })).status).toBe(403);
    expect(await g.agentOf(g.verify({ host: HUB, tok: token('boss@example.com') }))).toBe('none');
  });

  test('Coolify: admins only', async () => {
    expect((await g.verify({ host: COOLIFY, tok: token() })).status).toBe(403);
    const r = await g.verify({ host: COOLIFY, tok: token('admin@example.com') });
    expect([r.status, r.header('x-agentlab-admin')]).toEqual([200, '1']);
  });

  test('an unknown host is denied, even for an admin', async () => {
    expect((await g.verify({ host: 'evil.example.com', tok: token('admin@example.com') })).status).toBe(403);
    expect((await g.verify({ host: '', tok: token('admin@example.com') })).status).toBe(403);
  });

  test('mixed-case hosts and ports are normalised', async () => {
    expect(await g.agentOf(g.verify({ host: 'AGENTS.Example.COM:443', tok: token() }))).toBe('sara');
    expect((await g.verify({ host: 'Agents-COOLIFY.example.com', tok: token() })).status).toBe(403);
    expect(hostOf('Agents.Example.com.')).toBe('agents.example.com');
    expect(hostOf('[::1]:9')).toBe('[::1]');
    expect(portOf('a.example.com:8443', '')).toBe('8443');
    expect(portOf('a.example.com', '443')).toBe('443');
    expect(portOf('[::1]:9', '')).toBe('9');
  });

  test('wrong audience, wrong issuer, expired, no exp', async () => {
    expect((await g.verify({ tok: token('sara@example.com', { aud: ['other'] }) })).status).toBe(403);
    expect(
      (await g.verify({ tok: token('sara@example.com', { iss: 'https://evil.cloudflareaccess.com' }) })).status,
    ).toBe(403);
    const old = Math.trunc(Date.now() / 1000) - 3600;
    expect(
      (await g.verify({ tok: token('sara@example.com', { iat: old - 600, nbf: old - 600, exp: old }) })).status,
    ).toBe(403);
    expect((await g.verify({ tok: token('sara@example.com', { exp: undefined }) })).status).toBe(403);
  });

  test('a token issued in the future is refused, within the leeway it is not', async () => {
    const now = Math.trunc(Date.now() / 1000);
    expect((await g.verify({ tok: token('sara@example.com', { iat: now + 600, nbf: now }) })).status).toBe(403);
    expect((await g.verify({ tok: token('sara@example.com', { iat: now + 20, nbf: now + 20 }) })).status).toBe(200);
  });

  test('alg none and HS256 with the public key (key confusion) are refused', async () => {
    expect((await g.verify({ tok: forged('none') })).status).toBe(403);
    const pem = createPublicKey(KEY1.priv).export({ type: 'spki', format: 'pem' }).toString();
    expect((await g.verify({ tok: forged('HS256', pem) })).status).toBe(403);
  });

  test('signed by another key under a known kid', async () => {
    expect((await g.verify({ tok: token('sara@example.com', {}, KEY2.priv, 'k1') })).status).toBe(403);
  });

  test('no email claim', async () => {
    expect((await g.verify({ tok: token(null), said: 'sara@example.com' })).status).toBe(403);
  });

  test('a missing token is a 403, a page for browsers', async () => {
    const r = await g.verify({ said: 'sara@example.com', accept: 'text/html' });
    expect(r.status).toBe(403);
    expect(r.body).toContain('<html');
  });

  test("other modes' headers mean nothing here", async () => {
    expect((await g.verify({ login: 'sara@example.com', remote: 'sara@example.com' })).status).toBe(403);
  });

  test('the CF_Authorization cookie stands in for the header', async () => {
    const r = g.verify({ cookie: `other=1; CF_Authorization=${token()}`, said: 'sara@example.com' });
    expect(await g.agentOf(r)).toBe('sara');
  });

  test('an unknown kid fetches the keys again', async () => {
    expect((await g.verify({ tok: token() })).status).toBe(200);
    g.jwks = [KEY1.jwk, KEY2.jwk];
    expect((await g.verify({ tok: token('sara@example.com', {}, KEY2.priv, 'k2') })).status).toBe(200);
    expect(g.fetches.length).toBe(2);
  });

  test('refetching for unknown kids is rate limited', async () => {
    g.gate.keys.gap = 3600;
    expect((await g.verify({ tok: token() })).status).toBe(200);
    for (let i = 0; i < 5; i += 1) {
      expect((await g.verify({ tok: token('sara@example.com', {}, KEY2.priv, 'k2') })).status).toBe(403);
    }
    expect(g.fetches.length).toBe(1);
  });

  test('cluster.json is re-read when it changes', async () => {
    expect(await g.agentOf(g.verify({ tok: token() }))).toBe('sara');
    g.write(cluster({ owner: 'new@example.com' }));
    expect(await g.agentOf(g.verify({ tok: token() }))).toBe('gate');
    expect(await g.agentOf(g.verify({ tok: token('new@example.com') }))).toBe('sara');
  });

  test('a broken cluster.json keeps the last good one', async () => {
    expect((await g.verify({ tok: token() })).status).toBe(200);
    g.write(undefined, '{not json');
    expect(await g.agentOf(g.verify({ tok: token() }))).toBe('sara');
  });

  test('without any good cluster.json everything is denied', async () => {
    const other = new Harness();
    rmSync(other.path);
    expect((await other.verify({ tok: token() })).status).toBe(403);
    expect((await other.page()).status).toBe(403);
    await other.close();
  });

  test('an unconfigured audience denies', async () => {
    g.write(cluster({ audience: '' }));
    expect((await g.verify({ tok: token() })).status).toBe(403);
  });

  test('/verify answers any method, even with a body type and no body', async () => {
    expect((await g.verify({ tok: token(), method: 'POST' })).status).toBe(200);
    const r = await g.http(
      '/verify',
      {
        'X-Forwarded-Host': DOMAIN,
        'Cf-Access-Jwt-Assertion': token(),
        'Content-Type': 'application/json',
      },
      'PUT',
    );
    expect(r.status).toBe(200);
  });
});

describe('X-Agentlab-Site', () => {
  beforeEach(() => {
    fresh();
  });

  test('the site decides over the host', async () => {
    expect(await g.agentOf(g.verify({ site: 'agent', tok: token() }))).toBe('sara');
    expect(await g.agentOf(g.verify({ host: HUB, site: 'agent', tok: token() }))).toBe('sara');
    expect((await g.verify({ host: DOMAIN, site: 'hub', tok: token('new@example.com') })).status).toBe(403);
    expect((await g.verify({ host: DOMAIN, site: 'coolify', tok: token() })).status).toBe(403);
    expect((await g.verify({ host: DOMAIN, site: 'Coolify', tok: token('admin@example.com') })).status).toBe(200);
  });

  test('an unknown or empty site is refused', async () => {
    for (const site of ['pair', 'gate', '', 'agents']) {
      expect((await g.verify({ site, tok: token('admin@example.com') })).status).toBe(403);
    }
  });

  test('the host must still be ours', async () => {
    expect((await g.verify({ host: 'evil.example.com', site: 'agent', tok: token('admin@example.com') })).status).toBe(
      403,
    );
  });

  test('the coolify site needs a coolify domain', async () => {
    g.write({ ...cluster(), coolify_domain: '' });
    expect((await g.verify({ site: 'coolify', tok: token('admin@example.com') })).status).toBe(403);
  });

  test('the email header check follows the site', async () => {
    const r = await g.verify({ host: HUB, site: 'agent', tok: token('omar@example.com'), said: 'sara@example.com' });
    expect(r.status).toBe(403);
  });

  test('pages need the agent site', async () => {
    expect((await g.page('/_agentlab/', { site: 'agent' })).status).toBe(200);
    expect((await g.page('/_agentlab/', { site: 'hub' })).status).toBe(403);
    expect((await g.page('/_agentlab/', { host: HUB, site: 'agent' })).status).toBe(200);
  });
});

describe('tailscale', () => {
  const host = 'box.tail1234.ts.net';
  beforeEach(() => {
    fresh({ mode: 'tailscale', domain: host, hub: '' });
  });

  test('the login header is the identity', async () => {
    expect(await g.agentOf(g.verify({ host, login: 'Sara@Example.com' }))).toBe('sara');
  });

  test('the login header is required', async () => {
    expect((await g.verify({ host })).status).toBe(403);
    expect((await g.verify({ host, tok: token() })).status).toBe(403);
  });

  test('the site header on one name', async () => {
    expect(await g.agentOf(g.verify({ host, site: 'hub', login: 'sara@example.com' }))).toBe('sara');
    expect((await g.verify({ host, site: 'hub', login: 'new@example.com' })).status).toBe(403);
    expect(await g.agentOf(g.verify({ host, port: '8443', site: 'agent', login: 'new@example.com' }))).toBe('gate');
  });

  test('the hub is the same name on the hub port', async () => {
    expect(await g.agentOf(g.verify({ host, port: '8443', login: 'sara@example.com' }))).toBe('sara');
    expect((await g.verify({ host: `${host}:8443`, login: 'new@example.com' })).status).toBe(403);
    expect(await g.agentOf(g.verify({ host, port: '443', login: 'new@example.com' }))).toBe('gate');
  });

  test('a page of another site cannot reach the terminal, the browser view or the files', async () => {
    for (const tool of ['terminal/ws', 'browser/websockify', 'files/api/resources']) {
      const uri = `/_agentlab/${tool}`;
      for (const origin of ['https://evil.example', 'null', `https://${host}:8443`, `https://x${host}`]) {
        const r = await g.verify({ host, uri, login: 'sara@example.com', origin });
        expect([uri, origin, r.status]).toEqual([uri, origin, 403]);
      }
    }
  });

  test('its own pages, and clients that send no Origin, still reach the tools', async () => {
    const login = 'sara@example.com';
    for (const uri of ['/_agentlab/terminal/ws', '/_agentlab/browser/websockify', '/_agentlab/files/api/resources']) {
      expect((await g.verify({ host, uri, login, origin: `https://${host}` })).status).toBe(200);
      expect((await g.verify({ host, uri, login, origin: `HTTPS://${host.toUpperCase()}` })).status).toBe(200);
      expect((await g.verify({ host, uri, login })).status).toBe(200);
    }
    expect(
      (await g.verify({ host: `${host}:8443`, uri: '/_agentlab/files/', login, origin: `https://${host}:8443` }))
        .status,
    ).toBe(200);
  });

  test('T3 and the rest of the site are not held to the tool rule', async () => {
    for (const uri of ['/', '/api/auth/session', '/_agentlab/terminal-other']) {
      const r = await g.verify({ host, uri, login: 'sara@example.com', origin: 'https://evil.example' });
      expect([uri, r.status]).toEqual([uri, 200]);
    }
  });

  test('the onboarding link uses the hub port', async () => {
    g.done['sara'] = false;
    const r = await g.verify({ host, login: 'sara@example.com' });
    expect(r.status).toBe(302);
    expect(r.header('location')).toBe(`https://${host}:8443/agents/sara/onboarding`);
  });
});

describe('tinyauth', () => {
  beforeEach(() => {
    fresh({ mode: 'tinyauth' });
  });

  test('Remote-Email is the identity', async () => {
    expect(await g.agentOf(g.verify({ remote: 'omar@example.com' }))).toBe('omar');
  });

  test('Remote-Email is required', async () => {
    expect((await g.verify({ login: 'omar@example.com' })).status).toBe(403);
    expect((await g.verify({ remote: 'not-an-email' })).status).toBe(403);
  });
});

describe('the proof', () => {
  let keyFile: string;
  beforeEach(async () => {
    fresh();
    const folder = join(g.dir, 'gate-secrets');
    mkdirSync(folder);
    keyFile = join(folder, 'session.key');
    writeFileSync(keyFile, 'ab'.repeat(32));
    await g.use({ oidc: signingIn(folder) });
  });

  test('every signed-in mode signs its answer', async () => {
    const key = keyBytes('ab'.repeat(32));
    const cases = [
      ['cloudflare-access', { tok: token() }],
      ['tailscale', { login: 'Sara@example.com' }],
      ['tinyauth', { remote: 'sara@example.com' }],
    ] as const;
    for (const [mode, identity] of cases) {
      g.write(cluster({ mode }));
      const r = await g.verify(identity);
      expect(r.status).toBe(200);
      expect(check(key, r.header('x-agentlab-proof'), 'sara@example.com', '0', 'sara')).toBe(true);
    }
  });

  test('no session key, no proof', async () => {
    rmSync(keyFile);
    const r = await g.verify({ tok: token() });
    expect(r.status).toBe(200);
    expect(r.headers['x-agentlab-proof']).toBeUndefined();
  });
});

describe('mode none', () => {
  const saved = process.env['GATE_ALLOW_NONE'];
  beforeEach(() => {
    fresh({ mode: 'none' });
  });
  afterEach(() => {
    if (saved === undefined) delete process.env['GATE_ALLOW_NONE'];
    else process.env['GATE_ALLOW_NONE'] = saved;
  });

  test('needs GATE_ALLOW_NONE=1', async () => {
    process.env['GATE_ALLOW_NONE'] = '';
    expect((await g.verify()).status).toBe(403);
    process.env['GATE_ALLOW_NONE'] = '1';
    const r = await g.verify({ view: 'omar' });
    expect((await g.verify({ host: 'evil.example.com' })).status).toBe(403);
    expect(r.status).toBe(200);
    expect(r.header('x-agentlab-user')).toBe('local@localhost');
    expect(r.header('x-agentlab-admin')).toBe('1');
    expect(r.header('x-agentlab-agent')).toBe('omar');
  });

  test('refuses to start without it', () => {
    process.env['GATE_ALLOW_NONE'] = '0';
    expect(fromEnv({ GATE_CONFIG: g.path })).toBe(2);
    process.env['GATE_ALLOW_NONE'] = '1';
    expect(typeof fromEnv({ GATE_CONFIG: g.path })).toBe('object');
  });
});

describe('onboarding', () => {
  beforeEach(() => {
    fresh();
  });

  test("T3 paths of one's own agent go to onboarding", async () => {
    g.done['sara'] = false;
    const r = await g.verify({ tok: token(), uri: '/chat/42' });
    expect(r.status).toBe(302);
    expect(r.header('location')).toBe(`https://${HUB}/agents/sara/onboarding`);
  });

  test('not on /_agentlab paths', async () => {
    g.done['sara'] = false;
    expect(await g.agentOf(g.verify({ tok: token(), uri: '/_agentlab/terminal/' }))).toBe('sara');
    expect(await g.agentOf(g.verify({ tok: token(), uri: '/_agentlab' }))).toBe('sara');
  });

  test("an admin viewing someone else's agent is not sent there", async () => {
    await adminOpens();
    g.done['sara'] = false;
    expect(await g.agentOf(g.verify({ tok: token('admin@example.com'), view: 'sara' }))).toBe('sara');
  });

  test('not on the hub', async () => {
    g.done['sara'] = false;
    expect(await g.agentOf(g.verify({ host: HUB, tok: token() }))).toBe('sara');
  });

  test('done is remembered for good', async () => {
    for (let i = 0; i < 3; i += 1) expect((await g.verify({ tok: token() })).status).toBe(200);
    expect(g.asked).toEqual(['sara']);
  });

  test('not done is remembered briefly', async () => {
    g.done['sara'] = false;
    expect((await g.verify({ tok: token() })).status).toBe(302);
    g.done['sara'] = true;
    expect((await g.verify({ tok: token() })).status).toBe(302);
    expect(g.asked.length).toBe(1);
    g.gate.onboarding.notDoneTtlMs = 0;
    expect((await g.verify({ tok: token() })).status).toBe(200);
    expect(g.asked.length).toBe(2);
  });

  test('an agent that does not answer lets people through', async () => {
    g.done['sara'] = new Error('connection refused');
    expect(await g.agentOf(g.verify({ tok: token() }))).toBe('sara');
    expect(await g.agentOf(g.verify({ tok: token() }))).toBe('sara');
    expect(g.asked.length).toBe(2);
  });
});

describe('several agents', () => {
  beforeEach(() => {
    fresh();
    const data = cluster();
    const first = data.agents[0];
    if (!first) throw new Error('no agent');
    data.agents.push({ ...first, id: 'sara-lab', owner: 'sara@example.com', upstream: 'http://agent-sara-lab' });
    g.write(data);
    g.done['sara-lab'] = true;
  });

  test('no cookie gets the picker', async () => {
    expect(await g.agentOf(g.verify({ tok: token() }))).toBe('gate');
  });

  test("the cookie picks one's own second agent", async () => {
    expect(await g.agentOf(g.verify({ tok: token(), view: 'sara-lab' }))).toBe('sara-lab');
    expect(await g.agentOf(g.verify({ tok: token(), view: 'sara' }))).toBe('sara');
  });

  test("a cookie for someone else's agent is ignored", async () => {
    expect(await g.agentOf(g.verify({ tok: token(), view: 'omar' }))).toBe('gate');
  });

  test('onboarding applies to each owned agent', async () => {
    g.done['sara-lab'] = false;
    const r = await g.verify({ tok: token(), view: 'sara-lab' });
    expect(r.status).toBe(302);
    expect(r.header('location')).toBe(`https://${HUB}/agents/sara-lab/onboarding`);
  });

  test('the main domain lands on the hub', async () => {
    const r = await g.verify({ tok: token(), accept: 'text/html' });
    expect([r.status, r.header('location')]).toEqual([302, `https://${HUB}/`]);
  });

  test('T3 opened from the hub stays T3 for the session', async () => {
    const r = await g.verify({ tok: token(), uri: '/?t3', accept: 'text/html' });
    expect([r.status, r.header('location')]).toEqual([302, '/']);
    expect(r.cookies()[0]?.startsWith('agentlab_t3=1;')).toBe(true);
    expect((await g.verify({ tok: token(), cookie: 'agentlab_t3=1', accept: 'text/html' })).status).toBe(200);
  });

  test('T3 paths and scripts still reach T3', async () => {
    expect((await g.verify({ tok: token(), uri: '/threads/abc', accept: 'text/html' })).status).toBe(200);
    expect((await g.verify({ tok: token() })).status).toBe(200);
  });

  test("opening an agent's chats goes to T3, not the front door", async () => {
    const r = await g.page('/_agentlab/view/sara-lab?next=/', { agent: 'gate' });
    expect([r.status, r.header('location')]).toEqual([303, '/?t3']);
  });

  test('the hub is allowed', async () => {
    expect((await g.verify({ host: HUB, tok: token() })).status).toBe(200);
  });

  test('an owner may switch without being an admin', async () => {
    const r = await g.page('/_agentlab/view/sara-lab', { agent: 'gate' });
    expect(r.status).toBe(303);
    expect(r.cookies()[0]?.startsWith('agentlab_view=sara-lab;')).toBe(true);
    expect((await g.page('/_agentlab/view/omar', { agent: 'gate' })).status).toBe(403);
  });

  test("the picker lists one's own agents with the current one marked", async () => {
    const { body } = await g.page('/_agentlab/', { agent: 'sara-lab' });
    expect(body).toContain('/_agentlab/view/sara"');
    expect(body).not.toContain('/_agentlab/view/sara-lab"');
    expect(body).toContain('Current');
    expect(body).not.toContain('omar');
  });

  test("an admin's picker is grouped by owner", async () => {
    const data = cluster({ adminOpen: true });
    const first = data.agents[0];
    if (!first) throw new Error('no agent');
    data.agents.push({ ...first, id: 'sara-lab', owner: 'sara@example.com', upstream: 'http://agent-sara-lab' });
    g.write(data);
    const { body } = await g.page('/_agentlab/', { user: 'boss@example.com', agent: 'gate', admin: '1' });
    expect(body).toContain('sara@example.com');
    expect(body).toContain('omar@example.com');
    expect(body).toContain('/_agentlab/view/sara-lab');
  });
});

describe("admins and other people's agents", () => {
  const ADMIN = 'admin@example.com';
  const BOSS = 'boss@example.com'; // an admin with no agent
  const ELSEWHERE = '203.0.113.7, 10.0.0.1';

  describe('by default (auth.admin_open_agents off)', () => {
    beforeEach(() => {
      fresh();
    });

    test("a view cookie for someone else's agent is ignored, so no terminal, files or chats of theirs", async () => {
      expect(await g.agentOf(g.verify({ tok: token(ADMIN), view: 'sara' }))).toBe('admin');
      expect(await g.agentOf(g.verify({ tok: token(BOSS), view: 'sara' }))).toBe('gate');
      expect(await g.agentOf(g.verify({ tok: token(BOSS), view: 'sara', uri: '/_agentlab/terminal/' }))).toBe('gate');
      expect(g.audited).toEqual([]);
    });

    test('the view switch refuses it, for every way in', async () => {
      const as = { user: ADMIN, agent: 'admin', admin: '1' };
      expect((await g.page('/_agentlab/view/sara?next=/', as)).status).toBe(403);
      expect((await g.page('/_agentlab/t3/sara', as)).status).toBe(403);
      expect((await g.page('/_agentlab/view/sara', { ...as, user: BOSS })).status).toBe(403);
    });

    test('an admin still opens their own agent, the hub and the picker', async () => {
      expect(await g.agentOf(g.verify({ tok: token(ADMIN), view: 'admin' }))).toBe('admin');
      const r = await g.page('/_agentlab/view/admin?next=/', { user: ADMIN, agent: 'gate', admin: '1' });
      expect([r.status, r.cookies()[0]?.startsWith('agentlab_view=admin;')]).toEqual([303, true]);
      expect((await g.verify({ host: HUB, tok: token(BOSS) })).status).toBe(200);
      const { body } = await g.page('/_agentlab/', { user: ADMIN, agent: 'admin', admin: '1' });
      expect(body).toContain('/_agentlab/terminal/');
      expect(body).toContain(`https://${HUB}/`);
      expect(body).not.toContain('/_agentlab/view/sara');
      expect(body).not.toContain('omar@example.com');
      expect(g.audited).toEqual([]);
    });

    test('a cluster.json without the key (written before it existed) keeps them out too', async () => {
      const { auth, ...rest } = cluster();
      const { admin_open_agents: _, ...old } = auth;
      g.write({ ...rest, auth: old });
      expect(await g.agentOf(g.verify({ tok: token(ADMIN), view: 'sara' }))).toBe('admin');
    });
  });

  describe('with auth.admin_open_agents on', () => {
    beforeEach(() => {
      fresh({ adminOpen: true });
    });

    test('opening is written down before the cookie is set', async () => {
      const r = await g.page('/_agentlab/view/sara?next=/', {
        user: ADMIN,
        agent: 'admin',
        admin: '1',
        forwardedFor: ELSEWHERE,
      });
      expect(r.status).toBe(303);
      expect(g.audited).toEqual([
        {
          service: 'gate',
          action: 'agent.open',
          who: ADMIN,
          target: 'sara',
          owner: 'sara@example.com',
          from: ELSEWHERE,
          host: DOMAIN,
        },
      ]);
    });

    test('using it is written down once per window, not per request', async () => {
      const once = (): Promise<unknown> =>
        g.verify({ tok: token(ADMIN), view: 'omar', forwardedFor: ELSEWHERE, uri: '/_agentlab/terminal/' });
      for (let i = 0; i < 5; i += 1) await once();
      expect(g.audited.map((e) => [e.action, e.who, e.target, e.from])).toEqual([
        ['agent.use', ADMIN, 'omar', ELSEWHERE],
      ]);
      g.clock += USE_WINDOW_MS + 1;
      await once();
      expect(g.audited).toHaveLength(2);
    });

    test("one's own agent and the hub are never written down", async () => {
      await g.verify({ tok: token(ADMIN), view: 'admin' });
      await g.verify({ host: HUB, tok: token(ADMIN), view: 'omar' });
      await g.page('/_agentlab/view/admin', { user: ADMIN, agent: 'gate', admin: '1' });
      await g.verify({ tok: token('sara@example.com') });
      expect(g.audited).toEqual([]);
    });

    test('an audit log that cannot be written lets nobody in', async () => {
      g.auditDown = true;
      const open = await g.page('/_agentlab/view/omar', { user: ADMIN, agent: 'gate', admin: '1' });
      expect([open.status, open.cookies()]).toEqual([403, []]);
      expect((await g.verify({ tok: token(ADMIN), view: 'omar' })).status).toBe(403);
      expect((await g.verify({ tok: token(ADMIN), view: 'admin' })).status).toBe(200); // their own: nothing to write
      g.auditDown = false;
      expect((await g.verify({ tok: token(ADMIN), view: 'omar' })).status).toBe(200);
      expect(g.audited).toHaveLength(1);
    });
  });
});

describe('pages', () => {
  beforeEach(() => {
    fresh();
  });

  test('need pass 1 headers', async () => {
    expect((await g.page('/_agentlab/', { user: null })).status).toBe(403);
    expect((await g.http('/_agentlab/', { Host: DOMAIN })).status).toBe(403);
  });

  test("the menu shows one's own tools", async () => {
    const r = await g.page();
    expect(r.status).toBe(200);
    expect(r.body).toContain(`https://${HUB}/agents/sara`);
    expect(r.body).toContain('/_agentlab/accounts/browser');
    expect(r.body).toContain('/_agentlab/terminal/');
    expect(r.body).toContain('/_agentlab/files/');
    expect(r.body).not.toContain('omar');
    expect(r.body).not.toContain('All agents');
  });

  test('an admin sees everyone and the hub', async () => {
    await adminOpens();
    const { body } = await g.page('/_agentlab/', { user: 'admin@example.com', agent: 'admin', admin: '1' });
    expect(body).toContain('/_agentlab/view/omar');
    expect(body).toContain(`https://${HUB}/`);
  });

  test('the viewing banner', async () => {
    const { body } = await g.page('/_agentlab/', { user: 'admin@example.com', agent: 'omar', admin: '1' });
    expect(body).toContain('Stop viewing');
  });

  test('the onboarding banner', async () => {
    g.done['sara'] = false;
    expect((await g.page()).body).toContain(`https://${HUB}/agents/sara/onboarding`);
  });

  test('the no-agent page', async () => {
    const r = await g.page('/', { user: 'new@example.com', agent: 'gate' });
    expect(r.status).toBe(200);
    expect(r.body).toContain('have an agent yet');
  });

  test('only on the main domain', async () => {
    expect((await g.page('/_agentlab/', { host: HUB, admin: '1' })).status).toBe(403);
  });

  test('view sets the cookie for an admin', async () => {
    await adminOpens();
    const r = await g.page('/_agentlab/view/omar?next=/chat/1', { user: 'admin@example.com', admin: '1' });
    expect(r.status).toBe(303);
    expect(r.header('location')).toBe('/chat/1');
    const set = r.cookies()[0] ?? '';
    expect(set.startsWith('agentlab_view=omar;')).toBe(true);
    for (const flag of ['Path=/', 'HttpOnly', 'SameSite=Lax', 'Secure']) expect(set).toContain(flag);
  });

  test('view is refused for a non-admin and for a missing agent', async () => {
    expect((await g.page('/_agentlab/view/omar')).status).toBe(403);
    expect((await g.page('/_agentlab/view/ghost', { user: 'admin@example.com', admin: '1' })).status).toBe(403);
  });

  test('view/me clears the choice', async () => {
    const r = await g.page('/_agentlab/view/me');
    expect(r.status).toBe(303);
    expect(r.header('location')).toBe('/');
    expect(r.cookies()[0]).toContain('Max-Age=0');
  });

  test('no open redirects', async () => {
    for (const bad of ['//evil.com', '/\\evil.com', 'https://evil.com', 'evil', '/a\\b', '/a\r\nX: y']) {
      expect(safeNext(`next=${encodeURIComponent(bad)}`)).toBe('/');
    }
    expect(safeNext('next=/x?y=1')).toBe('/x?y=1');
    expect((await g.page('/_agentlab/view/me?next=//evil.com')).header('location')).toBe('/');
  });

  test('GET only', async () => {
    expect((await g.page('/_agentlab/', { method: 'POST' })).status).toBe(405);
  });

  test('HEAD answers like GET without a body', async () => {
    const r = await g.page('/_agentlab/', { method: 'HEAD' });
    expect([r.status, r.body]).toEqual([200, '']);
  });

  test('health', async () => {
    const r = await g.http('/health', {});
    expect([r.status, r.body]).toEqual([200, 'ok\n']);
    expect(r.header('cache-control')).toBe('no-store');
    expect(r.header('x-content-type-options')).toBe('nosniff');
  });
});

describe('pass 2 takes only the gate\u2019s proof', () => {
  const saved = process.env['GATE_ALLOW_NONE'];
  beforeEach(() => {
    fresh();
  });
  afterEach(() => {
    if (saved === undefined) delete process.env['GATE_ALLOW_NONE'];
    else process.env['GATE_ALLOW_NONE'] = saved;
  });

  test('headers with no proof name no one: no menu, no view cookie, no paired browser', async () => {
    // a container on an agent's network can reach the gate's port and send the edge's headers itself
    const admin = { user: 'admin@example.com', admin: '1', agent: 'admin', proof: null };
    for (const path of ['/_agentlab/', '/_agentlab/view/omar', '/_agentlab/t3/sara', '/_agentlab/view/me']) {
      const r = await g.page(path, { ...admin, user: path.includes('t3') ? 'sara@example.com' : admin.user });
      expect(r.status).toBe(403);
      expect(r.cookies()).toEqual([]);
    }
    expect(g.minted).toEqual([]); // no T3 session was asked for
  });

  test('a proof under another key, for other values, or past its time is refused', async () => {
    const other = proof(keyBytes('ef'.repeat(32)), 'sara@example.com', '0', 'sara');
    const asSara = proof(keyBytes(GATE_KEY), 'sara@example.com', '0', 'sara');
    const old = proof(keyBytes(GATE_KEY), 'sara@example.com', '0', 'sara', Date.now() - TTL_MS - 1000);
    const cases = [
      { proof: other },
      { proof: asSara, admin: '1' }, // sara's proof, the admin flag flipped
      { proof: asSara, agent: 'omar' },
      { proof: asSara, user: 'omar@example.com' },
      { proof: old },
      { proof: 'x'.repeat(12) },
    ];
    for (const c of cases) expect((await g.page('/_agentlab/t3/sara', c)).status).toBe(403);
    expect(g.minted).toEqual([]);
    expect((await g.page('/_agentlab/t3/sara', { proof: asSara })).status).toBe(303); // the same proof, unaltered
  });

  test('the proof pass 1 answered with is the one pass 2 takes, and only for those headers', async () => {
    const r = await g.verify({ tok: token('admin@example.com') });
    const sent = {
      user: r.header('x-agentlab-user'),
      admin: r.header('x-agentlab-admin'),
      agent: r.header('x-agentlab-agent'),
    };
    const proved = { ...sent, proof: r.header('x-agentlab-proof') };
    expect((await g.page('/_agentlab/', proved)).status).toBe(200);
    expect((await g.page('/_agentlab/', { ...proved, user: 'sara@example.com' })).status).toBe(403);
    expect((await g.page('/_agentlab/', { ...proved, admin: '0' })).status).toBe(403);
  });

  test('a hook proof is no person\u2019s proof', async () => {
    const hook = proof(keyBytes(GATE_KEY), 'hook:github', '0', '-');
    expect((await g.page('/_agentlab/', { user: 'hook:github', agent: '-', proof: hook })).status).toBe(403);
  });

  test('a gate with no session key trusts no page, as the hub trusts no answer', async () => {
    await g.use({ oidc: SessionsOidcService.make(undefined, quiet) });
    expect((await g.page('/_agentlab/', { proof: null })).status).toBe(403);
    expect((await g.page('/_agentlab/')).status).toBe(403);
  });

  test('mode none, allowed: the headers stand without a proof, as at the hub; not allowed: refused', async () => {
    g.write(cluster({ mode: 'none' }));
    await g.use({ oidc: SessionsOidcService.make(undefined, quiet) });
    process.env['GATE_ALLOW_NONE'] = '1';
    expect(
      (await g.page('/_agentlab/', { user: 'local@localhost', admin: '1', agent: 'sara', proof: null })).status,
    ).toBe(200);
    process.env['GATE_ALLOW_NONE'] = '';
    expect(
      (await g.page('/_agentlab/', { user: 'local@localhost', admin: '1', agent: 'sara', proof: null })).status,
    ).toBe(403);
  });
});

describe('inside the cluster’s range the gate answers the edge alone', () => {
  const EDGE = '10.207.0.2';
  const CLUSTER = '10.207.0.0/16';
  const FOREIGN = '10.207.1.5'; // a companion on an agent's network
  const COOLIFY = '10.0.13.2'; // the edge on Coolify's own network for the core stack, outside the range

  test('another address in the range is refused on /verify, pages and every other path, before any rule runs', async () => {
    fresh({ edge: EDGE, cluster: CLUSTER });
    const via = { tok: token(), from: FOREIGN };
    expect((await g.verify(via)).status).toBe(403);
    expect((await g.verify({ ...via, method: 'POST' })).status).toBe(403);
    expect((await g.page('/_agentlab/', { from: FOREIGN })).status).toBe(403);
    expect((await g.http('/health', {}, 'GET', FOREIGN)).status).toBe(403);
    expect((await g.http('/nothing', {}, 'DELETE', FOREIGN)).status).toBe(403);
    expect(g.asked).toEqual([]); // no rule ran: not even the onboarding check
  });

  test('the edge is answered, as IPv4 or IPv4-mapped IPv6', async () => {
    fresh({ edge: EDGE, cluster: CLUSTER });
    expect(await g.agentOf(g.verify({ tok: token(), from: EDGE }))).toBe('sara');
    expect(await g.agentOf(g.verify({ tok: token(), from: `::ffff:${EDGE}` }))).toBe('sara');
    expect((await g.page('/_agentlab/', { from: EDGE })).status).toBe(200);
  });

  test('an address outside the range is answered: Coolify’s network holds the core services alone', async () => {
    fresh({ edge: EDGE, cluster: CLUSTER });
    for (const from of [COOLIFY, `::ffff:${COOLIFY}`, '172.18.0.5', '10.206.255.255', '10.208.0.0']) {
      expect(await g.agentOf(g.verify({ tok: token(), from }))).toBe('sara');
    }
  });

  test('the container’s own loopback is answered, so its health check keeps working', async () => {
    fresh({ edge: EDGE, cluster: CLUSTER });
    for (const from of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      expect((await g.http('/health', {}, 'GET', from)).status).toBe(200);
    }
  });

  test('every other address in the range is refused, mapped or not, to its first and last', async () => {
    fresh({ edge: EDGE, cluster: CLUSTER });
    const others = [
      '10.207.0.3',
      '10.207.0.20',
      '10.207.0.0',
      '10.207.255.255',
      '::ffff:10.207.0.3',
      '::FFFF:10.207.2.2',
    ];
    for (const from of others) expect((await g.verify({ tok: token(), from })).status).toBe(403);
  });

  test('a request with no socket address is refused', () => {
    const edge = SessionsEdgeService.make(EDGE, parseRange(CLUSTER));
    expect(edge.allows(undefined)).toBe(false);
  });

  test('without GATE_CLUSTER every address is answered, as before the compose was applied', async () => {
    fresh();
    expect(await g.agentOf(g.verify({ tok: token(), from: FOREIGN }))).toBe('sara');
    expect((await g.http('/health', {}, 'GET', FOREIGN)).status).toBe(200);
    fresh({ edge: EDGE });
    expect(await g.agentOf(g.verify({ tok: token(), from: FOREIGN }))).toBe('sara');
  });

  test('the range is read from the environment; empty is unset and a broken one stops the gate', () => {
    fresh();
    const parts = fromEnv({ GATE_CONFIG: g.path, GATE_FROM: EDGE, GATE_CLUSTER: CLUSTER });
    if (typeof parts !== 'object') throw new Error('did not start');
    expect([FOREIGN, EDGE, COOLIFY].map((from) => parts.edge.allows(from))).toEqual([false, true, true]);
    const none = fromEnv({ GATE_CONFIG: g.path, GATE_FROM: EDGE, GATE_CLUSTER: '' });
    if (typeof none !== 'object') throw new Error('did not start');
    expect(none.edge.allows(FOREIGN)).toBe(true);
    for (const broken of ['10.207.0.0', '10.207.0.0/33', 'not/16', '10.207.0/16', '10.207.0.0/']) {
      expect(fromEnv({ GATE_CONFIG: g.path, GATE_FROM: EDGE, GATE_CLUSTER: broken })).toBe(2);
    }
  });
});

describe('a real server', () => {
  beforeEach(() => {
    fresh();
  });

  test('listens, and a forwardAuth POST with a JSON type but no body is answered', async () => {
    const app = await g.app;
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const base = `http://127.0.0.1:${address.port}`;
    expect(await (await fetch(`${base}/health`)).text()).toBe('ok\n');
    const res = await fetch(`${base}/verify`, {
      method: 'POST',
      headers: { 'X-Forwarded-Host': DOMAIN, 'Cf-Access-Jwt-Assertion': token(), 'Content-Type': 'application/json' },
    });
    expect([res.status, res.headers.get('x-agentlab-agent')]).toEqual([200, 'sara']);
  });

  test('a big Cookie jar still fits, as it did in the Python gate', async () => {
    const app = await g.app;
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const res = await fetch(`http://127.0.0.1:${address.port}/verify`, {
      headers: { 'X-Forwarded-Host': DOMAIN, Cookie: `junk=${'x'.repeat(40_000)}; CF_Authorization=${token()}` },
    });
    expect([res.status, res.headers.get('x-agentlab-agent')]).toEqual([200, 'sara']);
  });

  test('a page path with bad percent-encoding still gets the page; a method no route knows gets a 405', async () => {
    const app = await g.app;
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const base = `http://127.0.0.1:${address.port}`;
    const pageHeaders = {
      Host: DOMAIN,
      'X-Agentlab-User': 'sara@example.com',
      'X-Agentlab-Agent': 'sara',
      'X-Agentlab-Admin': '0',
      'X-Agentlab-Proof': proof(keyBytes(GATE_KEY), 'sara@example.com', '0', 'sara'),
    };
    const bad = await fetch(`${base}/_agentlab/%zz`, { headers: pageHeaders });
    expect([bad.status, bad.headers.get('content-type')]).toEqual([200, 'text/html; charset=utf-8']);
    expect(await bad.text()).toContain('Signed in as sara@example.com');
    const dav = await fetch(`${base}/verify`, {
      method: 'PROPFIND',
      headers: { 'X-Forwarded-Host': DOMAIN, 'Cf-Access-Jwt-Assertion': token() },
    });
    expect([dav.status, await dav.text()]).toEqual([405, 'Method not allowed\n']);
    expect(dav.headers.get('x-agentlab-user')).toBeNull();
  });
});

describe('Access keys right after a start', () => {
  beforeEach(() => {
    fresh();
  });

  test("a page's parallel requests wait for the one key fetch instead of being refused", async () => {
    let release = (): void => undefined;
    const gateOpen = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fetched = 0;
    await g.use({
      keys: SessionsTokensService.make(
        quiet,
        async () => {
          fetched += 1;
          await gateOpen;
          return [KEY1.jwk];
        },
        30,
      ),
    });
    const replies = Promise.all(Array.from({ length: 5 }, () => g.verify({ tok: token() })));
    await Bun.sleep(20);
    release();
    expect((await replies).map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(fetched).toBe(1);
  });
});

describe("agentctl's cluster.json", () => {
  test('the gate reads cluster.example.json', () => {
    // cluster.example.json is agentctl's rendering of cluster.example.toml (a cli test keeps it current)
    const cfg = new Config(readCluster(join(REPO, 'cluster.example.json')));
    expect([cfg.mode, [...cfg.admins], cfg.name]).toEqual(['cloudflare-access', ['admin@example.com'], 'example']);
    expect([cfg.domain, cfg.hubDomain, cfg.https]).toEqual([DOMAIN, HUB, false]);
    expect([...cfg.agents.keys()]).toEqual(['admin', 'sara', 'sara-mobile']);
    expect(cfg.owned('sara@example.com')).toEqual(['sara', 'sara-mobile']);
    expect(cfg.upstream('sara')).toBe('http://agent-sara');
  });
});
