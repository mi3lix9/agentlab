// Who gets in (hub/tests/test_hub.py Access): the edge's X-Agentlab-User only with the gate's proof, each sign-in mode,
// a published port's one owner, "none" only when allowed, the host agent, and the HTTP server's own headers.
import { check, proof, TTL_MS, viewerOf } from '@agentlab/platform/auth';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { shortHost } from '#backend/src/features/deploys/utils/actions.ts';
import { accountsUrl, agent, agents } from '#backend/src/features/agents/index.ts';
import { nav, overview } from '#backend/src/features/overview/index.ts';
import { manage } from '#backend/src/features/deploys/utils/page.ts';
import {
  editCluster,
  GATE_KEY,
  get,
  post,
  proved,
  testHub,
  useMode,
  viewAs,
  type TestHub,
} from '#tests/backend/support/hub/harness.ts';

// the gate's X-Agentlab-Proof for sara (admin '0', agent 'sara') under GATE_KEY, made at 1_700_000_000;
// gate/tests/test_oidc.py pins the same literal
const GOLDEN_PROOF = '1700000120.voQ8HSUKZ4MMvP-VyHa5zA1FiD23o22vO6YejBhCJ2c';

let t: TestHub;
beforeEach(() => {
  t = testHub();
  useMode(t, 'cloudflare-access');
});

async function who(headers: Record<string, string>): Promise<unknown> {
  const answer = await get(t, '/api/nav', headers);
  if (answer.status !== 200) return answer.status;
  return (answer.json as { agents: { name: string }[] }).agents.map((a) => a.name);
}

describe('access', () => {
  test('an admin sees every agent', async () => {
    expect(await who(proved('admin@example.com', '1', 'admin'))).toEqual(['admin', 'sara', 'lab']);
  });

  test("an admin's list keeps another person's agent under Others while it starts or is down", async () => {
    t.up.down.add('sara');
    const cards = ((await agents(viewAs(t, 'admin@example.com'))) as { agents: Record<string, unknown>[] }).agents;
    const mine = new Map(cards.map((a) => [a['name'], a['mine']]));
    expect([mine.get('admin'), mine.get('sara')]).toEqual([true, false]);
  });

  test('an owner, by any case of their email, sees their own agents', async () => {
    expect(await who(proved('Sara@example.com', '0', 'sara'))).toEqual(['sara', 'lab']);
    const sara = viewerOf(t.hub.cluster(), 'Sara@example.com');
    expect([sara.email, sara.admin, [...sara.agents].sort()]).toEqual(['sara@example.com', false, ['lab', 'sara']]);
  });

  test('anything but the gate proving who it is gets nothing', async () => {
    const sara = proved('sara@example.com', '0', 'sara');
    const { 'x-agentlab-user': _user, ...noUser } = sara;
    const cases: Record<string, Record<string, string>> = {
      'no headers': {},
      'no user header': noUser,
      'no proof': { 'x-agentlab-user': 'sara@example.com' },
      "an Access token is the gate's to check": {
        'x-agentlab-user': 'sara@example.com',
        'cf-access-jwt-assertion': 'a.b.c',
      },
      'someone else': { ...sara, 'x-agentlab-user': 'admin@example.com' },
      expired: {
        ...sara,
        'x-agentlab-proof': proof(GATE_KEY, 'sara@example.com', '0', 'sara', Date.now() - TTL_MS - SECOND_MS),
      },
      tampered: { ...sara, 'x-agentlab-agent': 'lab' },
      garbage: { ...sara, 'x-agentlab-proof': 'a.b' },
      'nobody with an agent': proved('stranger@example.com'),
    };
    for (const [why, headers] of Object.entries(cases)) expect([why, await who(headers)]).toEqual([why, 403]);
    writeFileSync(t.env.gateKey, ''); // no session key: nobody gets in
    expect(await who(sara)).toBe(403);
  });

  test("the gate's proof format is pinned", () => {
    expect(proof(GATE_KEY, 'sara@example.com', '0', 'sara', 1_700_000_000 * SECOND_MS)).toBe(GOLDEN_PROOF);
    expect(check(GATE_KEY, GOLDEN_PROOF, 'sara@example.com', '0', 'sara', 1_700_000_000 * SECOND_MS)).toBe(true);
    expect(check(GATE_KEY, GOLDEN_PROOF, 'sara@example.com', '0', 'sara', 1_700_000_121 * SECOND_MS)).toBe(false);
  });

  test("tailscale mode needs the gate's proof too", async () => {
    useMode(t, 'tailscale');
    expect(await who({ 'x-agentlab-user': 'sara@example.com' })).toBe(403);
    expect(await who(proved('sara@example.com'))).toEqual(['sara', 'lab']);
  });

  test("every signed-in mode takes only the gate's proof", async () => {
    for (const mode of ['cloudflare-access', 'tailscale', 'netbird', 'tinyauth']) {
      useMode(t, mode);
      expect([mode, await who(proved())]).toEqual([mode, ['admin', 'sara', 'lab']]);
      const forged = { 'x-agentlab-user': 'admin@example.com', 'remote-email': 'admin@example.com' };
      expect([mode, await who(forged)]).toEqual([mode, 403]);
    }
  });

  test("a published port's one owner needs no headers, and takes none", async () => {
    const hub = testHub({ HUB_PUBLISHED_OWNER: 'Sara@example.com' });
    useMode(hub, 'cloudflare-access');
    const one = { ...hub, app: hub.hub.hub.server({ published: true }) };
    const answer = await get(one, '/api/nav');
    // they run the setup (an admin's view), and their own agents are the ones they own
    const listed = (answer.json as { agents: { name: string; mine: boolean }[] }).agents;
    expect(listed.filter((a) => a.mine).map((a) => a.name)).toEqual(['sara', 'lab']);
    expect((await get(one, '/api/nav', { 'x-agentlab-user': 'sara@example.com' })).status).toBe(403);
    expect(await who({})).toBe(403); // without the setting, nobody
  });

  test('on the listener the edge, companions and the channels services reach, no headers are nobody', async () => {
    const hub = testHub({ HUB_PUBLISHED_OWNER: 'sara@example.com' });
    useMode(hub, 'tailscale');
    for (const path of ['/api/nav', '/api/events', '/api/docket/issues', '/']) {
      expect([path, (await get(hub, path)).status]).toEqual([path, 403]);
    }
    expect((await post(hub, '/api/nav', {})).status).toBe(403);
  });

  test('auth.mode "none" answers only when allowed', async () => {
    useMode(t, 'none');
    expect(await who({})).toEqual(['admin', 'sara', 'lab']);
    expect(await who({ 'x-agentlab-user': 'sara@example.com' })).toEqual(['sara', 'lab']);
    const closed = testHub({ HUB_ALLOW_NONE: '' });
    useMode(closed, 'none');
    expect((await get(closed, '/api/nav')).status).toBe(403);
  });
});

describe('the host agent', () => {
  test("is the first admin's, reached on the host, with none of a container agent's parts", async () => {
    editCluster(t, (conf) => {
      conf['host_agent'] = {
        id: 'host',
        owner: 'admin@example.com',
        upstream: 'http://10.207.0.1',
        publish: { t3: 7181 },
        host: true,
      };
    });
    const c = t.hub.cluster();
    expect(c.agents.map((a) => a.id)).toContain('host');
    expect([...viewerOf(c, 'admin@example.com').agents].sort()).toEqual(['admin', 'host']);
    expect(viewerOf(c, 'sara@example.com').agents.has('host')).toBe(false);
    // it has no container stack, so it is up when it answers, not when containers run
    const v = viewAs(t, 'admin@example.com');
    const page = (await agent(v, 'host')) as Record<string, unknown> & { agent: Record<string, unknown> };
    expect(page['up']).toBe(true);
    expect(page.agent['host']).toBe(true); // the web tells it apart
    expect('host' in ((await agent(v, 'admin')) as { agent: object }).agent).toBe(false);
    expect('containers' in page).toBe(false);
    expect(page['disk']).toBeNull();
    // Manage agents resizes and removes containers: the host agent is none
    expect(((await manage(v)) as { agents: { id: string }[] }).agents.map((a) => a.id)).not.toContain('host');
    const menu = new Map(((await nav(v)) as { agents: Record<string, unknown>[] }).agents.map((a) => [a['name'], a]));
    expect(menu.get('host')?.['host']).toBe(true);
    expect(menu.get('admin')?.['host']).toBeUndefined();
    // Needs-you names it as what it is, not by its id
    const titles = ((await overview(v)) as { needs: { title: string }[] }).needs.map((n) => n.title);
    expect(titles).toContain('The host agent is not signed in to GitHub');
    expect(titles.some((x) => x.startsWith('host '))).toBe(false);
    // its way in is its own T3 port; no terminal, files or browser behind the gate
    const there = { ...v, ctx: { ...v.ctx, host: 'homebox.tail.ts.net' } };
    expect(((await agent(there, 'host')) as { agent: { links: unknown } }).agent.links).toEqual({
      chat: 'http://homebox.tail.ts.net:7181/',
    });
    expect(accountsUrl(c, '', 'host')).toBe('http://10.207.0.1:8790');
  });

  test('its links use the short tailnet name when the hub was opened on the full one', async () => {
    editCluster(t, (conf) => {
      conf['domain'] = 'homebox.tail.ts.net';
      conf['short_host'] = 'homebox';
      conf['host_agent'] = {
        id: 'host',
        owner: 'admin@example.com',
        upstream: 'http://10.207.0.1',
        publish: { t3: 7181 },
      };
    });
    const v = viewAs(t, 'admin@example.com');
    const at = async (host: string) =>
      ((await agent({ ...v, ctx: { ...v.ctx, host } }, 'host')) as { agent: { links: { chat: string } } }).agent.links
        .chat;
    expect(await at('homebox.tail.ts.net')).toBe('http://homebox:7181/');
    expect(await at('192.168.1.11')).toBe('http://192.168.1.11:7181/'); // a host the device already reached
  });

  test('is down when it does not answer', async () => {
    editCluster(t, (conf) => {
      conf['host_agent'] = { id: 'host', owner: 'admin@example.com', upstream: 'http://10.207.0.1', publish: {} };
    });
    t.up.down.add('host');
    const page = (await agent(viewAs(t, 'admin@example.com'), 'host')) as { up: boolean; agent: object };
    expect(page.up).toBe(false);
    expect(page.agent).toEqual({ name: 'host', online: false, host: true, state: 'offline' });
  });

  test('is left out of the agents tile and shown on its own, up or down', async () => {
    editCluster(t, (conf) => {
      conf['host_agent'] = { id: 'host', owner: 'admin@example.com', upstream: 'http://10.207.0.1', publish: {} };
    });
    // summaries are cached a while, so it is down from the start
    t.up.down.add('host');
    const v = viewAs(t, 'admin@example.com');
    const { tiles } = (await overview(v)) as {
      tiles: { agents: { online: number; total: number; off: { name: string }[] }; host?: { state: string } };
    };
    expect(tiles.host).toEqual({ state: 'offline' });
    const people = ((await nav(v)) as { agents: { host?: boolean; state: string }[] }).agents.filter((a) => !a.host);
    expect([tiles.agents.online, tiles.agents.total]).toEqual([
      people.filter((a) => a.state === 'online').length,
      people.length,
    ]);
    expect(tiles.agents.off.map((a) => a.name)).not.toContain('host');
    // a person who isn't an admin never hears of it
    const hers = ((await overview(viewAs(t, 'sara@example.com'))) as { tiles?: object }).tiles ?? {};
    expect('host' in hers).toBe(false);
  });
});

describe('the short address', () => {
  test('is on Manage on a tailnet only, and Change queues agentctl address set', async () => {
    expect('address' in ((await get(t, '/api/manage', proved())).json as object)).toBe(false);
    expect((await post(t, '/api/manage/address', { shortHost: 'box' }, proved())).status).toBe(400);
    editCluster(t, (conf) => {
      conf['domain'] = 'homebox.tail.ts.net';
      conf['short_host'] = 'homebox';
      (conf['auth'] as Record<string, unknown>)['mode'] = 'tailscale';
      conf['hub'] = { ...(conf['hub'] as object), publish: 7190 };
    });
    const v = viewAs(t, 'admin@example.com');
    expect(((await manage(v)) as { address: unknown }).address).toEqual({
      short: 'homebox',
      set: false,
      full: 'homebox.tail.ts.net',
      hub: 'http://homebox:7190',
      hubFull: 'http://homebox.tail.ts.net:7190',
    });
    const dotted = await shortHost(t.hub, v.ctx, { shortHost: 'a.b' }).catch(String);
    expect(dotted).toContain('one name with no dots');
    const named = await shortHost(t.hub, v.ctx, { shortHost: 'Box' });
    const found = await shortHost(t.hub, v.ctx, { shortHost: '' });
    expect([named, found]).toEqual(['Links will use box.', 'Looking for the short address.']);
    expect(t.up.manageAsked.map((m) => m.job)).toEqual([
      { op: 'address.set', shortHost: 'box' },
      { op: 'address.set', shortHost: 'auto' },
    ]);
  });
});

describe('NetBird on Manage', () => {
  test('shows each listed person and the NetBird user pinned for them, nothing else about NetBird, and only in that mode', async () => {
    expect('netbird' in ((await get(t, '/api/manage', proved())).json as object)).toBe(false);
    editCluster(t, (conf) => {
      const auth = conf['auth'] as Record<string, unknown>;
      auth['mode'] = 'netbird';
      auth['netbird'] = {
        management_url: 'https://api.example.com',
        address: '100.64.0.1',
        port: 80,
        interface: 'wt0',
        users_group: 'agentlab-users',
        admins_group: '',
        users: { 'sara@example.com': 'u-sara' },
      };
    });
    const shown = ((await manage(viewAs(t, 'admin@example.com'))) as { netbird: Record<string, unknown> }).netbird;
    expect(shown['people']).toContainEqual({ email: 'sara@example.com', userId: 'u-sara' });
    expect(shown['people']).toContainEqual({ email: 'admin@example.com', userId: '' });
    expect([shown['usersGroup'], shown['adminsGroup']]).toEqual(['agentlab-users', '']);
    expect(JSON.stringify(shown)).not.toContain('api.example.com'); // the management address and token stay on the host
  });
});

describe('the HTTP server', () => {
  test('answers health, refuses strangers, gzips for a client that takes it', async () => {
    expect((await get(t, '/health')).status).toBe(200);
    for (const path of ['/api/nav', '/', '/agents']) expect([path, (await get(t, path)).status]).toEqual([path, 403]);
    for (const path of ['/api/agents/admin', '/api/companions/scout', '/api/services', '/api/secrets']) {
      expect([path, (await get(t, path, proved('sara@example.com'))).status]).toEqual([path, 403]);
    }
    const zipped = await t.app.inject({
      method: 'GET',
      url: '/api/companions/scout',
      headers: { host: 'hub.example.com', ...proved(), 'accept-encoding': 'gzip' },
    });
    const said = [zipped.headers['content-encoding'], zipped.headers['vary'], Number(zipped.headers['content-length'])];
    expect(said).toEqual(['gzip', 'Accept-Encoding', zipped.rawPayload.length]);
    const plain = await get(t, '/api/companions/scout', proved());
    expect(JSON.parse(gunzipSync(zipped.rawPayload).toString('utf8'))).toEqual(plain.json);
    expect((await get(t, '/api/companions/scout/tasks/nope', proved())).status).toBe(404);
  });

  test('a bundle gzipped at build time goes out as it is, to a client that takes gzip only', async () => {
    mkdirSync(join(t.env.static, 'assets'), { recursive: true });
    writeFileSync(join(t.env.static, 'assets', 'a.js'), 'let a = 1;');
    writeFileSync(join(t.env.static, 'assets', 'a.js.gz'), gzipSync('let a = 2;'));
    for (const [accept, want] of [
      ['gzip', 'let a = 2;'],
      ['', 'let a = 1;'],
    ] as const) {
      const r = await t.app.inject({
        method: 'GET',
        url: '/assets/a.js',
        headers: { host: 'hub.example.com', ...proved(), 'accept-encoding': accept },
      });
      const body = r.headers['content-encoding'] === 'gzip' ? gunzipSync(r.rawPayload) : r.rawPayload;
      expect(body.toString('utf8')).toBe(want);
    }
    expect(readFileSync(join(t.env.static, 'assets', 'a.js'), 'utf8')).toBe('let a = 1;');
  });
});
