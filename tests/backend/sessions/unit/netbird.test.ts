// The gate in auth.mode netbird: who a request is comes from the NetBird peer it came from, by the management API.
// Identity is the NetBird user (by id, then email), never the device; a peer or user that can't be resolved is refused.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, keyBytes } from '@agentlab/platform/auth';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Logger } from '@agentlab/platform/log';
import { SessionsSecretsService } from '#backend/src/features/sessions/index.ts';
import {
  MISS_GAP_MS,
  SessionsNetbirdService,
  TTL_MS,
  type SessionsNetbird,
} from '#backend/src/features/sessions/netbird.service.ts';
import { Harness, signingIn } from '#tests/backend/support/gate/harness.ts';
import { FakeNetbird, TOKEN } from '#tests/support/netbird.ts';

const DOMAIN = 'box.netbird.example';
const SARA = { id: 'idp|sara', email: 'sara@example.com' };
const OMAR = { id: 'idp|omar', email: 'omar@example.com' };
const BOSS = { id: 'idp|boss', email: 'boss@example.com' };
// addresses of the peers (devices) in the fake network
const SARA_T3_DESKTOP = '100.64.0.11';
const SARA_T3_PHONE = '100.64.0.12';
const SARA_BROWSER = '100.64.0.13';
const OMAR_LAPTOP = '100.64.0.21';
const BOSS_LAPTOP = '100.64.0.31';

let g: Harness;
let nb: FakeNetbird;
let logged: string[];
let folder: string;

const logger: Logger = {
  info: (m) => logged.push(String(m)),
  warn: (m) => logged.push(String(m)),
  error: (m) => logged.push(String(m)),
};

function network(): void {
  nb.users = [SARA, OMAR, BOSS];
  nb.peers = [
    { ip: SARA_T3_DESKTOP, user: SARA.id },
    { ip: SARA_T3_PHONE, user: SARA.id },
    { ip: SARA_BROWSER, user: SARA.id },
    { ip: OMAR_LAPTOP, user: OMAR.id },
    { ip: BOSS_LAPTOP, user: BOSS.id },
  ];
}

type Settings = Partial<ClusterJson['auth']['netbird']>;

async function start(settings: Settings = {}): Promise<void> {
  g = new Harness({ mode: 'netbird', domain: DOMAIN, hub: '', netbird: settings });
  nb = new FakeNetbird();
  logged = [];
  folder = join(g.dir, 'gate-secrets');
  mkdirSync(folder);
  writeFileSync(join(folder, 'session.key'), 'ab'.repeat(32));
  writeFileSync(join(folder, 'netbird-token'), `${TOKEN}\n`);
  network();
  await use();
}

function use(): Promise<void> {
  const secrets = SessionsSecretsService.make(folder);
  const netbird: SessionsNetbird = SessionsNetbirdService.make(secrets, logger, { fetch: nb.fetch, now: () => nb.now });
  return g.use({ oidc: signingIn(folder), netbird });
}

const from = (address: string, more: Record<string, string> = {}) => ({ host: DOMAIN, forwardedFor: address, ...more });

afterEach(async () => {
  await g.close();
});

describe('who a peer is', () => {
  beforeEach(async () => {
    await start();
  });

  test("one person's three devices (two T3 clients and a browser) are the same person and agent, with no pairing", async () => {
    const key = keyBytes('ab'.repeat(32));
    for (const address of [SARA_T3_DESKTOP, SARA_T3_PHONE, SARA_BROWSER]) {
      const r = await g.verify(from(address));
      expect(r.status).toBe(200);
      expect(r.header('x-agentlab-user')).toBe('sara@example.com');
      expect(r.header('x-agentlab-agent')).toBe('sara');
      expect(r.header('x-agentlab-admin')).toBe('0');
      expect(check(key, r.header('x-agentlab-proof'), 'sara@example.com', '0', 'sara')).toBe(true);
    }
    expect(nb.reads()).toBe(1); // one directory read served all three
    expect(g.minted).toEqual([]); // nothing was paired
  });

  test('two people on one cluster each get their own agent and never the other', async () => {
    expect(await g.agentOf(g.verify(from(SARA_BROWSER)))).toBe('sara');
    expect(await g.agentOf(g.verify(from(OMAR_LAPTOP)))).toBe('omar');
    // omar asking for sara's agent by a cookie, or as a page, is refused
    const view = await g.page('/_agentlab/view/sara', { host: DOMAIN, user: 'omar@example.com', agent: 'omar' });
    expect(view.status).toBe(403);
    // the agent a view cookie names that is not his own is ignored
    expect(await g.agentOf(g.verify({ ...from(OMAR_LAPTOP), view: 'sara' }))).toBe('omar');
  });

  test('a forged X-Forwarded-For entry before the real one, or any identity header, names no one', async () => {
    // omar's laptop claims to be sara's browser: the edge's own (last) entry is who it is
    const forged = await g.verify(from(`${SARA_BROWSER}, ${OMAR_LAPTOP}`));
    expect(forged.header('x-agentlab-user')).toBe('omar@example.com');
    expect(forged.header('x-agentlab-agent')).toBe('omar');
    const headers = await g.verify({ ...from(OMAR_LAPTOP), login: 'sara@example.com', remote: 'sara@example.com' });
    expect(headers.header('x-agentlab-user')).toBe('omar@example.com');
  });

  test('an address that is no NetBird peer is refused', async () => {
    for (const address of ['203.0.113.9', '100.64.9.9', '10.0.0.5', '::1']) {
      expect((await g.verify(from(address))).status).toBe(403);
    }
    expect((await g.verify({ host: DOMAIN })).status).toBe(403); // no source address at all
  });

  test('a peer with no user (a setup key), a service user and a blocked user are never a person', async () => {
    nb.users.push(
      { id: 'idp|bot', email: 'sara@example.com', service: true },
      { id: 'idp|gone', email: 'x@example.com', blocked: true },
    );
    nb.peers.push(
      { ip: '100.64.0.41' }, // enrolled with a setup key
      { ip: '100.64.0.42', user: 'idp|bot' },
      { ip: '100.64.0.43', user: 'idp|gone' },
      { ip: '100.64.0.44', user: 'idp|deleted' }, // its user was removed
      { ip: '100.64.0.45', user: SARA.id, expired: true },
    );
    nb.now += TTL_MS + 1;
    for (const address of ['100.64.0.41', '100.64.0.42', '100.64.0.43', '100.64.0.44', '100.64.0.45']) {
      expect((await g.verify(from(address))).status).toBe(403);
    }
  });

  test('the host must still be one of the cluster names', async () => {
    expect((await g.verify({ host: 'evil.example.com', forwardedFor: SARA_BROWSER })).status).toBe(403);
  });
});

describe('when NetBird cannot be read', () => {
  beforeEach(async () => {
    await start();
  });

  test('the API down refuses, never allows, and says so', async () => {
    nb.down = true;
    const r = await g.verify({ ...from(SARA_BROWSER), accept: 'text/html' });
    expect(r.status).toBe(503);
    expect(r.header('x-agentlab-user')).toBe('');
    expect(r.body).toContain('NetBird could not be reached');
  });

  test('the token is never logged or sent anywhere but NetBird', async () => {
    nb.down = true;
    await g.verify(from(SARA_BROWSER));
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain(TOKEN);
  });

  test('a read is cached for the TTL; once it is stale and the API is down, nobody gets in', async () => {
    expect((await g.verify(from(SARA_BROWSER))).status).toBe(200);
    nb.down = true;
    nb.now += TTL_MS - 1000;
    expect((await g.verify(from(SARA_BROWSER))).status).toBe(200);
    nb.now += 2000;
    expect((await g.verify(from(SARA_BROWSER))).status).toBe(503);
    expect((await g.verify(from(OMAR_LAPTOP))).status).toBe(503);
  });

  test('a rejected token (401) refuses everyone', async () => {
    writeFileSync(join(folder, 'netbird-token'), 'wrong-token');
    expect((await g.verify(from(SARA_BROWSER))).status).toBe(503);
  });

  test('no token saved yet refuses everyone', async () => {
    writeFileSync(join(folder, 'netbird-token'), '');
    expect((await g.verify(from(SARA_BROWSER))).status).toBe(503);
  });
});

describe('devices and users come and go', () => {
  beforeEach(async () => {
    await start();
  });

  test('a new device works within seconds; an unknown address does not hammer the API', async () => {
    expect((await g.verify(from(SARA_BROWSER))).status).toBe(200);
    nb.peers.push({ ip: '100.64.0.14', user: SARA.id });
    expect((await g.verify(from('100.64.0.14'))).status).toBe(403); // inside the miss gap: the cache is asked
    expect(nb.reads()).toBe(1);
    nb.now += MISS_GAP_MS;
    expect((await g.verify(from('100.64.0.14'))).status).toBe(200);
    expect(nb.reads()).toBe(2);
  });

  test('removing one device drops that device only; removing the user drops all of theirs, within the TTL', async () => {
    expect((await g.verify(from(SARA_T3_PHONE))).status).toBe(200);
    nb.peers = nb.peers.filter((p) => p.ip !== SARA_T3_PHONE);
    nb.now += TTL_MS + 1;
    expect((await g.verify(from(SARA_T3_PHONE))).status).toBe(403);
    expect((await g.verify(from(SARA_BROWSER))).status).toBe(200);
    expect((await g.verify(from(SARA_T3_DESKTOP))).status).toBe(200);
    nb.users = nb.users.filter((u) => u.id !== SARA.id);
    nb.now += TTL_MS + 1;
    for (const address of [SARA_T3_DESKTOP, SARA_BROWSER]) expect((await g.verify(from(address))).status).toBe(403);
    expect((await g.verify(from(OMAR_LAPTOP))).status).toBe(200);
  });

  test('a blocked user is refused on the next read', async () => {
    expect((await g.verify(from(OMAR_LAPTOP))).status).toBe(200);
    nb.users = nb.users.map((u) => (u.id === OMAR.id ? { ...u, blocked: true } : u));
    nb.now += TTL_MS + 1;
    expect((await g.verify(from(OMAR_LAPTOP))).status).toBe(403);
  });
});

describe('the person is the user id, then the email', () => {
  test('a pinned id keeps the person when their NetBird email changes', async () => {
    await start({ users: { 'sara@example.com': SARA.id } });
    nb.users = nb.users.map((u) => (u.id === SARA.id ? { ...u, email: 'sara.new@elsewhere.example' } : u));
    const r = await g.verify(from(SARA_BROWSER));
    expect(r.status).toBe(200);
    expect(r.header('x-agentlab-user')).toBe('sara@example.com');
    expect(r.header('x-agentlab-agent')).toBe('sara');
  });

  test("another NetBird user with a pinned person's email is refused, never given their view", async () => {
    await start({ users: { 'sara@example.com': SARA.id }, users_group: 'agentlab-users' });
    nb.users.push({ id: 'idp|imposter', email: 'Sara@Example.com' });
    nb.peers.push({ ip: '100.64.0.51', user: 'idp|imposter', groups: ['agentlab-users'] });
    nb.now += TTL_MS + 1;
    const r = await g.verify(from('100.64.0.51'));
    expect(r.status).toBe(403);
    expect(r.header('x-agentlab-user')).toBe('');
    expect((await g.verify(from(SARA_BROWSER))).header('x-agentlab-user')).toBe('sara@example.com');
  });

  test('an unpinned person is matched by email, whatever its case', async () => {
    await start();
    nb.users = nb.users.map((u) => (u.id === OMAR.id ? { ...u, email: 'OMAR@Example.com' } : u));
    expect((await g.verify(from(OMAR_LAPTOP))).header('x-agentlab-user')).toBe('omar@example.com');
  });
});

describe('who may use the cluster', () => {
  const STRANGER = { id: 'idp|stranger', email: 'stranger@example.com' };
  const AT = '100.64.0.61';

  // a NetBird user nobody listed, on a peer in these groups
  async function withStranger(settings: Settings, groups: string[] = []): Promise<void> {
    await start(settings);
    nb.users.push(STRANGER);
    nb.peers.push({ ip: AT, user: STRANGER.id, groups });
  }

  test('a NetBird user who is not set up is told so, and sees nothing', async () => {
    await withStranger({});
    const r = await g.verify({ ...from(AT), accept: 'text/html' });
    expect(r.status).toBe(403);
    expect(r.body).toContain('not set up on this agentlab');
    expect(r.body).toContain('Ask your admin');
    expect(r.header('x-agentlab-user')).toBe('');
    expect((await g.verify(from(AT))).body).toContain('not set up on this agentlab');
  });

  test("a NetBird group's peers may sign in without an agent, and see no one else's", async () => {
    await withStranger({ users_group: 'agentlab-users' }, ['agentlab-users']);
    const r = await g.verify(from(AT));
    expect(r.status).toBe(200);
    expect(r.header('x-agentlab-user')).toBe('stranger@example.com');
    expect(r.header('x-agentlab-agent')).toBe('gate'); // the picker: no agent yet
    expect(r.header('x-agentlab-admin')).toBe('0');
    // not the hub (no agent, no admin), and never another person's agent
    expect((await g.verify({ ...from(AT), port: '8443' })).status).toBe(403);
    expect((await g.verify({ ...from(AT), view: 'sara' })).header('x-agentlab-agent')).toBe('gate');
  });

  test('a peer outside the group is still not set up', async () => {
    await withStranger({ users_group: 'agentlab-users' }, ['other']);
    expect((await g.verify(from(AT))).status).toBe(403);
  });

  test('a peer in the admins group is an admin; the proof says so', async () => {
    await withStranger({ admins_group: 'agentlab-admins' }, ['agentlab-admins']);
    const r = await g.verify(from(AT));
    expect(r.status).toBe(200);
    expect(r.header('x-agentlab-admin')).toBe('1');
    expect(check(keyBytes('ab'.repeat(32)), r.header('x-agentlab-proof'), 'stranger@example.com', '1', 'gate')).toBe(
      true,
    );
  });

  test("the config's admins are admins on any device", async () => {
    await start();
    expect((await g.verify(from(BOSS_LAPTOP))).header('x-agentlab-admin')).toBe('1');
    expect((await g.verify(from(SARA_BROWSER))).header('x-agentlab-admin')).toBe('0');
  });
});

describe('plain http over the tunnel', () => {
  beforeEach(async () => {
    await start();
  });

  test('the hub is the same name on the hub port, and the onboarding link is plain http', async () => {
    expect(await g.agentOf(g.verify({ ...from(SARA_BROWSER), port: '8443' }))).toBe('sara');
    expect((await g.verify({ ...from(OMAR_LAPTOP), host: `${DOMAIN}:8443`, site: 'hub' })).status).toBe(200);
    g.done['sara'] = false;
    const r = await g.verify(from(SARA_BROWSER));
    expect(r.status).toBe(302);
    expect(r.header('location')).toBe(`http://${DOMAIN}:8443/agents/sara/onboarding`);
  });

  test("the gate's cookies are not Secure: a browser would never keep them over http", async () => {
    const r = await g.page(`/_agentlab/view/sara`, { host: DOMAIN, user: 'sara@example.com' });
    expect(r.status).toBe(303);
    expect(r.cookies().join(';')).toContain('agentlab_view=sara');
    expect(r.cookies().join(';')).not.toContain('Secure');
  });
});
