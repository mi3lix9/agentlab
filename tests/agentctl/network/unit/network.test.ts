// Ported from cli/tests/test_cli.py: PrivateNetwork, RequireWarp, EnrollmentExposure, HostTunnelCheck and PrivateHttps
// (the private network through the Cloudflare One client, against a fake account).
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { HTTPS as HTTPS_MACHINE, httpsState, type HttpsState } from '#agentctl/src/features/network/machine.ts';
import { ApiError, cloudflare, HttpsNotReady } from '#agentctl/src/features/network/index.ts';
import { idpStatePath } from '#agentctl/src/features/network/utils/names.ts';
import { REAUTH } from '#agentctl/src/features/network/utils/reauth.ts';
import type { Fact } from '#agentctl/src/features/network/utils/types.ts';
import * as config from '#tests/agentctl/support/config.ts';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { Checks, render } from '#agentctl/src/features/stacks/index.ts';
import * as install from '#agentctl/src/features/setup/utils/install.ts';
import * as machine from '#agentctl/src/core/utils/machine.ts';
import { IllegalStateError } from '#agentctl/src/core/utils/machine.ts';
import type { Answers } from '#agentctl/src/features/setup/utils/setup.ts';
import { tomlText } from '#agentctl/src/features/setup/utils/toml.ts';
import * as util from '#agentctl/src/core/util.ts';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { FakeCloudflare } from '#tests/agentctl/support/fake-cloudflare.ts';
import { at, BASE, problems, PUBLIC, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { networkWith, type Network } from '#tests/agentctl/support/network.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';

type Json = Record<string, unknown>;

const run = Effect.runPromise;
const rendering = stacksOver(utilWith()).render;

let tmp: string;
let done: () => void;
let configPath: string;
let fake: FakeCloudflare;
let net: Network;

beforeEach(() => {
  [tmp, done] = tempDir();
  mkdirSync(`${tmp}/secrets`);
  writeFileSync(`${tmp}/secrets/cf.token`, 'api-token');
  configPath = `${tmp}/cluster.toml`;
  net = networkWith();
  fake = new FakeCloudflare();
  spyOn(globalThis, 'fetch').mockImplementation(fake.fetch as typeof fetch);
  quiet();
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

function cloudflareSection(): string {
  return `\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "${tmp}/secrets/cf.token"\n`;
}

async function runSetup(): Promise<Cluster> {
  const cfg = config.load(configPath);
  await run(net.setup.setup(cfg, new Plan(false), configPath));
  return cfg;
}

async function checksOf(cfg: Cluster = config.load(configPath)): Promise<Record<string, Fact>> {
  return Object.fromEntries((await run(net.checks.clientOnly(cfg))).map((c) => [c[0], c]));
}

async function failure(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof util.Failed || error instanceof ApiError) return error.message;
    throw error;
  }
  throw new Error('it did not fail');
}

const objs = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

describe('PrivateNetwork', () => {
  let text: string;

  beforeEach(() => {
    text = BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) + cloudflareSection();
    writeFileSync(configPath, text);
  });

  // An account with its own setup: enrollment for a reusable email list, and a rule only that list passes.
  function customAccount(): Json {
    fake.lists['dbteam'] = ['boss@example.com', 'dev@other.com'];
    fake.policies.push({ id: 'db', name: 'DB team', decision: 'allow', include: [{ email_list: { id: 'dbteam' } }] });
    const theirs = {
      id: 'theirs',
      name: 'Only the DB team over the tunnel',
      action: 'block',
      filters: ['l4'],
      traffic: 'net.dst.ip in {10.0.0.0/8}',
      identity: 'not(identity.email in $dbteam)',
      precedence: 1000,
      enabled: true,
    };
    fake.gateway.push({ ...theirs });
    return theirs;
  }

  function ours(): Record<string, Json> {
    return Object.fromEntries(
      fake.gateway.filter((r) => String(r['name']).startsWith('agentlab-test')).map((r) => [String(r['name']), r]),
    );
  }

  test("the gateway rule goes ahead of the account's own, and blocks nothing", async () => {
    const theirs = customAccount();
    // left by an earlier version
    fake.gateway.push({
      id: 'old',
      name: 'agentlab-test only agentlab',
      action: 'block',
      filters: ['l4'],
      precedence: 999,
    });
    await runSetup();
    expect(Object.entries(ours()).map(([n, r]) => [n, r['action'], r['filters'], r['precedence']])).toEqual([
      ['agentlab-test allow', 'allow', ['l4'], 999],
    ]);
    const allow = ours()['agentlab-test allow'] ?? {};
    expect(allow['traffic']).toBe('net.dst.ip == 10.207.0.2 and net.dst.port in {80 443}');
    for (const email of ['boss@example.com', 'sara@example.com', 'omar@example.com'])
      expect(String(allow['identity'])).toContain(email);
    expect(fake.gateway.find((r) => r['id'] === 'theirs')).toEqual(theirs); // untouched
    const before = fake.writes.length;
    await runSetup();
    expect(fake.writes.slice(before)).toEqual([]);
  });

  test("gateway rules follow the people and the account's order", async () => {
    customAccount();
    await runSetup();
    writeFileSync(configPath, text.replace('owner = "omar@example.com"', 'owner = "dev@other.com"'));
    await runSetup();
    const allow = ours()['agentlab-test allow'] ?? {};
    expect(String(allow['identity'])).toContain('dev@other.com');
    expect(String(allow['identity'])).not.toContain('omar@example.com');
    if (fake.gateway[0]) fake.gateway[0]['precedence'] = 500; // the admin moved their rule up
    await runSetup();
    expect(Object.values(ours()).map((r) => r['precedence'])).toEqual([499]);
  });

  test('HTTP rules have their own order', async () => {
    customAccount();
    const dni = { id: 'h', name: 'Do not inspect', precedence: 0, action: 'off', filters: ['http'], traffic: 'x' };
    fake.gateway.push({ ...dni });
    await runSetup();
    expect(Object.values(ours()).map((r) => r['precedence'])).toEqual([999]); // just ahead of the account's network rule at 1000
    expect(fake.gateway.find((r) => r['id'] === 'h')).toEqual(dni);
  });

  test("the account's first rules move down just enough", async () => {
    const theirs = customAccount();
    const first = { id: 'x', name: 'first', precedence: 0, action: 'allow', filters: ['l4'], traffic: 'a' };
    const next = { ...first, id: 'y', name: 'next', precedence: 1, version: 3 };
    const far = { ...first, id: 'z', name: 'far', precedence: 5 };
    fake.gateway.push({ ...first }, { ...next }, { ...far });
    await runSetup();
    const byName = Object.fromEntries(fake.gateway.map((r) => [String(r['name']), r]));
    expect(['agentlab-test allow', 'first', 'next', 'far'].map((n) => [n, byName[n]?.['precedence']])).toEqual([
      ['agentlab-test allow', 2],
      ['first', 3],
      ['next', 4],
      ['far', 5],
    ]);
    const { precedence: _a, ...firstNow } = byName['first'] ?? {};
    const { precedence: _b, ...firstBefore } = first;
    expect(firstNow).toEqual(firstBefore);
    expect(byName['next']).not.toHaveProperty('version'); // bookkeeping is never sent back
    expect(byName['Only the DB team over the tunnel']?.['precedence']).toBe(theirs['precedence']);
    const before = fake.writes.length;
    await runSetup();
    expect(fake.writes.slice(before)).toEqual([]);
  });

  test('private is the default and has no public hostnames', async () => {
    expect(config.privateNetwork(config.load(configPath))).toBe(true);
    await runSetup();
    expect(fake.dns).toEqual([]);
    const conf = fake.configs['t1']?.['config'] as Json;
    expect(conf['ingress']).toEqual([{ service: 'http_status:404' }]);
    expect(at(conf, 'warp-routing', 'enabled')).toBe(true);
    expect(
      fake.routes
        .map((r) => [r['hostname'], r['tunnel_id'], r['comment']])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['agents-hub.example.com', 't1', 'agentlab-test'],
      ['agents.example.com', 't1', 'agentlab-test'],
    ]);
    expect(fake.apps.length).toBe(1);
    const app = fake.apps[0] ?? {};
    expect(new Set(objs(app['destinations']).map((d) => d['type']))).toEqual(new Set(['private']));
    expect(new Set(objs(app['destinations']).map((d) => d['port_range']))).toEqual(new Set(['80']));
    expect(app['allow_authenticate_via_warp']).toBe(true);
  });

  test('a second run changes nothing', async () => {
    await runSetup();
    const before = fake.writes.length;
    await runSetup();
    expect(fake.writes.slice(before)).toEqual([]);
  });

  test('Bark turned on later gets its route on apply, and never an Access login', async () => {
    await runSetup();
    writeFileSync(configPath, `${text}\n[hub]\nbark_port = 7192\n`);
    await run(net.setup.syncPeople(config.load(configPath), new Plan(false)));
    expect(fake.routes.map((r) => [r['hostname'], r['tunnel_id']])).toContainEqual(['bark.example.com', 't1']);
    await runSetup();
    expect(fake.apps.length).toBe(1);
    expect(objs(fake.apps[0]?.['destinations']).map((d) => d['hostname'])).not.toContain('bark.example.com');
    expect(fake.dns).toEqual([]);
  });

  test("switching from public removes only agentlab's public objects", async () => {
    writeFileSync(
      configPath,
      text
        .replace('team = "example"', 'team = "example"\nnetwork = "public"')
        .replace(
          'hub_domain = "agents-hub.example.com"',
          'hub_domain = "agents-hub.example.com"\npair_domain = "{id}-t3.example.com"',
        ),
    );
    await runSetup();
    fake.dns.push({ id: 'mine', name: 'shop.example.com', type: 'A', content: '1.2.3.4' });
    fake.apps.push({ id: 'x1', name: 'payroll', destinations: [{ uri: 'pay.example.com' }] });
    writeFileSync(configPath, text);
    await runSetup();
    expect(fake.dns.map((r) => r['id'])).toEqual(['mine']);
    expect(fake.apps.map((a) => String(a['name'])).sort()).toEqual(['agentlab-test', 'payroll']);
    expect(fake.policies.map((p) => p['name'])).not.toContain('agentlab-test apps');
    expect(new Set(objs(fake.apps[0]?.['destinations']).map((d) => d['type']))).toEqual(new Set(['private']));
  });

  const hosts = (profile: Json | undefined): unknown[] => objs(profile?.['include']).map((e) => e['host']);
  const reauth = (host: string): Json => ({ host, description: REAUTH });
  function tunnelIdp(): void {
    writeFileSync(configPath, text.replace('team = "example"', 'team = "example"\ntunnel_idp = true'));
  }

  test('include-mode profiles get only the team domain by default', async () => {
    const own = [{ host: 'intranet.example.com' }];
    fake.profile = { default: true, include: [...own] };
    fake.profiles = [
      { policy_id: 'mac', name: 'Macs', include: [...own] },
      { policy_id: 'ops', name: 'Ops', exclude: [{ address: '10.0.0.0/8' }] },
    ];
    fake.idps = [{ id: 'g1', type: 'google-apps', name: 'Google' }];
    await runSetup();
    const want = ['intranet.example.com', 'example.cloudflareaccess.com'];
    expect(hosts(fake.profile)).toEqual(want);
    const [mac, ops] = fake.profiles;
    expect(hosts(mac)).toEqual(want);
    expect(ops).not.toHaveProperty('include');
    const checks = await checksOf();
    expect(checks['client-reauth']?.[1]).toBe(true);
    expect(checks).not.toHaveProperty('split-tunnel-sign-in');
    expect(existsSync(idpStatePath(config.load(configPath)))).toBe(false);
  });

  test('tunnel_idp adds the sign-in provider and says what it routes', async () => {
    tunnelIdp();
    fake.profile = { default: true, include: [{ host: 'intranet.example.com' }] };
    fake.idps = [{ id: 'g1', type: 'google-apps', name: 'Google' }];
    await runSetup();
    expect(hosts(fake.profile)).toEqual([
      'intranet.example.com',
      'example.cloudflareaccess.com',
      'accounts.google.com',
    ]);
    const changes = OUT.changes.map((c) => c.change).join('\n');
    expect(changes).toContain('every Google sign-in on enrolled devices goes through WARP');
    expect(Effect.runSync(net.client.addedIdps(config.load(configPath)))).toEqual({
      '/accounts/acc/devices/policy/include': ['accounts.google.com'],
    });
    expect((await checksOf())['client-reauth']?.[1]).toBe(true);
  });

  test("setup removes the IdP hosts agentlab added and keeps a person's own", async () => {
    fake.profile = {
      default: true,
      include: [
        { host: 'intranet.example.com' },
        reauth('example.cloudflareaccess.com'),
        reauth('accounts.google.com'),
      ],
    };
    fake.profiles = [
      { policy_id: 'mac', name: 'Macs', include: [{ host: 'accounts.google.com', description: 'ours' }] },
    ];
    fake.idps = [{ id: 'g1', type: 'google-apps', name: 'Google' }];
    const before = await checksOf();
    const [, ok, message, fix, severity] = before['split-tunnel-sign-in'] ?? [];
    expect([ok, severity]).toEqual([false, 'warning']);
    expect(message).toContain("the default device profile's Include list has accounts.google.com");
    expect(message).toContain('every Google sign-in on enrolled devices goes through WARP');
    expect(fix).toContain('agentctl cloudflare setup');
    expect(fix).toContain('Zero Trust');

    const cfg = config.load(configPath);
    const writes = fake.writes.length;
    await run(net.setup.setup(cfg, new Plan(true), configPath));
    expect(fake.writes.length).toBe(writes);
    expect(OUT.changes.map((c) => c.change).join('\n')).toContain(
      'remove accounts.google.com from the Include list of the default device profile (agentlab added it; it ' +
        'routed every Google sign-in through WARP)',
    );

    await runSetup();
    expect(hosts(fake.profile)).toEqual(['intranet.example.com', 'example.cloudflareaccess.com']);
    expect(objs(fake.profiles[0]?.['include'])).toEqual([
      { host: 'accounts.google.com', description: 'ours' },
      reauth('example.cloudflareaccess.com'),
    ]);
    // the person's own entry still draws the warning, now without agentlab's
    const after = String((await checksOf())['split-tunnel-sign-in']?.[2]);
    expect(after).toContain("the 'Macs' device profile's Include list has accounts.google.com");
    expect(after).not.toContain('default');
  });

  test('an IdP host a person removed is not added back without --readd-idp', async () => {
    tunnelIdp();
    fake.profile = { default: true, include: [{ host: 'intranet.example.com' }] };
    fake.idps = [{ id: 'g1', type: 'google-apps', name: 'Google' }];
    await runSetup();
    fake.profile = {
      ...fake.profile,
      include: objs(fake.profile['include']).filter((e) => e['host'] !== 'accounts.google.com'),
    };
    const writes = fake.writes.length;
    await runSetup();
    expect(fake.writes.slice(writes).filter(([, p]) => p.endsWith('/include'))).toEqual([]);
    expect(hosts(fake.profile)).not.toContain('accounts.google.com');
    expect(OUT.warnings.join('\n')).toContain('--readd-idp');
    const checks = await checksOf();
    expect(checks['client-reauth']?.[1]).toBe(true);
    expect(checks['client-reauth-idp']?.slice(1, 2)).toEqual([false]);
    expect(checks['client-reauth-idp']?.[4]).toBe('warning');

    await run(net.setup.setup(config.load(configPath), new Plan(false), configPath, undefined, true));
    expect(hosts(fake.profile)).toContain('accounts.google.com');
  });

  test('doctor names a profile without the team domain', async () => {
    fake.profile = { default: true, include: [{ host: 'intranet.example.com' }] };
    const [, ok, message] = (await checksOf())['client-reauth'] ?? [];
    expect(ok).toBe(false);
    expect(message).toContain('default device profile is in Include mode without example.cloudflareaccess.com');
    expect(message).not.toContain('accounts.google.com');
  });

  test('tunnel_idp is read, checked and off by default', () => {
    expect(resolve(BASE).cloudflare.tunnel_idp).toBe(false); // an old cluster.toml without the key
    expect(resolve(BASE.replace('team = "example"', 'team = "example"\ntunnel_idp = true')).cloudflare.tunnel_idp).toBe(
      true,
    );
    expect(problems(BASE.replace('team = "example"', 'team = "example"\ntunnel_idp = "yes"'))).toContain(
      'tunnel_idp must be true or false',
    );
    expect(problems(PUBLIC.replace('network = "public"', 'network = "public"\ntunnel_idp = true'))).toContain(
      'tunnel_idp is for network = "private" or require_warp',
    );
    const warp = PUBLIC.replace('network = "public"', 'network = "public"\nrequire_warp = true\ntunnel_idp = true');
    expect(problems(warp)).toBe('');
  });

  test("someone else's route for our name stops setup", async () => {
    fake.routes.push({ id: 'x', hostname: 'agents.example.com', tunnel_id: 'other', comment: 'prod' });
    expect(await failure(runSetup)).toContain('another tunnel');
    expect(fake.routes[0]?.['id']).toBe('x');
  });

  test('pair_domain is refused', () => {
    writeFileSync(
      configPath,
      text.replace(
        'hub_domain = "agents-hub.example.com"',
        'hub_domain = "agents-hub.example.com"\npair_domain = "{id}-t3.example.com"',
      ),
    );
    expect(() => config.load(configPath)).toThrow(/pair_domain/);
  });

  test('the tunnel runs next to the edge, with no host port 80', () => {
    const cfg = config.load(configPath);
    const edge = Effect.runSync(rendering.edgeService(cfg));
    expect((edge['ports'] as string[]).map((p) => p.split(':').at(-2))).not.toContain('80');
    expect(edge['command']).toContain('--entrypoints.ingress.address=:80');
    expect(at(edge, 'networks', 'agentlab-edge', 'ipv4_address')).toBe(render.EDGE_IP);
    expect(at(edge, 'networks', 'agentlab-edge', 'aliases')).toEqual([
      'edge',
      'agents.example.com',
      'agents-hub.example.com',
    ]);
    const tunnel = Effect.runSync(rendering.core(cfg)).services['cloudflared'] ?? {};
    expect(tunnel['extra_hosts']).toEqual([
      `agents.example.com:${render.EDGE_IP}`,
      `agents-hub.example.com:${render.EDGE_IP}`,
    ]);
    expect(Object.keys(tunnel['networks'] as Json)).toEqual(['agentlab-edge']);
    expect(tunnel).not.toHaveProperty('ports');
    expect(tunnel['command']).toContain('--token-file');
  });

  test('the token never appears in the compose text', () => {
    const cfg = config.load(configPath);
    writeFileSync(`${cfg.data}/secrets/cloudflare-tunnel.token`, 'eyJ-secret-tunnel-token');
    const compose = Effect.runSync(rendering.allFiles(cfg)).get('compose/agentlab-core/docker-compose.yml') ?? '';
    expect(compose).not.toContain('eyJ-secret-tunnel-token');
    expect(compose).not.toContain('TUNNEL_TOKEN');
  });

  test('public keeps the host tunnel and loopback ingress', () => {
    const pub = resolve(PUBLIC);
    const edge = Effect.runSync(rendering.edgeService(pub));
    expect(Effect.runSync(rendering.core(pub)).services).not.toHaveProperty('cloudflared');
    expect(at(edge, 'networks', 'agentlab-edge', 'aliases')).toEqual(['edge']);
    expect(edge['ports']).toContain('127.0.0.1:8088:8088');
    expect(edge['command']).toContain('--entrypoints.ingress.address=:8088');
  });

  test('the tunnel container gets its own copy of the token', async () => {
    const cfg = config.load(configPath);
    writeFileSync(`${cfg.data}/secrets/cloudflare-tunnel.token`, 'tok\n');
    const chown = mock((_path: string, _uid: number) => Effect.void);
    await run(applyWith(utilWith({ chown })).files.tunnelTokenCopy(cfg, new Plan(false)));
    const dst = `${cfg.data}/${render.TUNNEL_TOKEN_DIR}/token`;
    expect(readFileSync(dst, 'utf8')).toBe('tok');
    expect(statSync(dst).mode & 0o777).toBe(0o400);
    expect(chown).toHaveBeenCalledWith(dst, render.CLOUDFLARED_UID);
  });

  test("doctor's facts", async () => {
    await runSetup();
    const cfg = config.load(configPath);
    const ok = async (): Promise<Record<string, boolean>> =>
      Object.fromEntries(Object.values(await checksOf(cfg)).map(([id, passed]) => [id, passed]));
    expect(await ok()).toEqual({
      'gateway-proxy': true,
      'client-session': true,
      'client-reauth': true,
      'client-sign-in': true,
      'client-enrollment': true,
      'private-app': true,
      'hostname-routes': true,
      'no-public-dns': true,
    });
    fake.settings = { gateway_proxy_enabled: false };
    fake.dns.push({ id: 'x', name: 'agents.example.com', type: 'A', content: '1.2.3.4' });
    const now = await ok();
    expect(now['gateway-proxy']).toBe(false);
    expect(now['no-public-dns']).toBe(false);
  });

  test('the token asks for the routes and devices permissions', () => {
    const keys = cloudflare.neededPermissions(config.load(configPath));
    expect(keys).toContain('routes');
    expect(keys).toContain('devices');
    expect(cloudflare.neededPermissions(resolve(PUBLIC))).not.toContain('routes');
  });
});

describe('RequireWarp', () => {
  beforeEach(() => {
    writeFileSync(
      configPath,
      PUBLIC.replace('data = "/srv/agentlab"', `data = "${tmp}"`).replace(
        'network = "public"',
        'network = "public"\nrequire_warp = true',
      ) + cloudflareSection(),
    );
  });

  test('the policy requires the gateway check, and the app takes client sessions', async () => {
    await runSetup();
    expect(fake.posture.length).toBe(1);
    const check = fake.posture[0] ?? {};
    expect(check['type']).toBe('gateway');
    expect(fake.policies.length).toBe(1);
    expect(fake.policies[0]?.['require']).toEqual([{ device_posture: { integration_uid: check['id'] } }]);
    expect(fake.apps[0]?.['allow_authenticate_via_warp']).toBe(true);
    expect(fake.dns.length).toBeGreaterThan(0);
  });

  test('an existing gateway check is reused, and reruns change nothing', async () => {
    fake.posture.push({ id: 'gw', type: 'gateway', name: 'Gateway' });
    await runSetup();
    expect(fake.posture.length).toBe(1);
    expect(fake.policies[0]?.['require']).toEqual([{ device_posture: { integration_uid: 'gw' } }]);
    const before = fake.writes.length;
    await runSetup();
    expect(fake.writes.slice(before)).toEqual([]);
  });

  test('require_warp with private is a mistake', () => {
    expect(problems(BASE.replace('team = "example"', 'team = "example"\nrequire_warp = true'))).toContain(
      'require_warp',
    );
  });
});

describe('EnrollmentExposure', () => {
  beforeEach(async () => {
    writeFileSync(
      configPath,
      BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`).replace(
        'admins = ["boss@example.com"]',
        'admins = ["boss@example.com"]\nallow_domains = ["example.com"]',
      ) + cloudflareSection(),
    );
    await runSetup();
  });

  test('another app admitting the whole domain is a warning, and untouched', async () => {
    fake.policies.push({ id: 'dbp', name: 'DB everyone', include: [{ email_domain: { domain: 'Example.com' } }] });
    fake.apps.push({ id: 'db', name: 'company-db', policies: [{ id: 'dbp' }], destinations: [] });
    fake.apps.push({
      id: 'pay',
      name: 'payroll',
      policies: [{ id: 'x', include: [{ email: { email: 'a@example.com' } }] }],
    });
    const before = fake.writes.length;
    const check = (await checksOf())['enrollment-exposure'];
    expect(check?.[4]).toBe('warning');
    expect(check?.[2]).toContain('company-db admits everyone @example.com');
    expect(check?.[2]).not.toContain('payroll');
    expect(check?.[2]).not.toContain('agentlab');
    expect(fake.writes.length).toBe(before);
  });

  test('no warning when other apps list people', async () => {
    expect(await checksOf()).not.toHaveProperty('enrollment-exposure');
  });

  test('private routes without an app are an info line', async () => {
    fake.ipRoutes = [
      { network: '10.0.5.0/24', tunnel_name: 'prod' },
      { network: '10.0.9.7/32', tunnel_name: 'prod' },
    ];
    fake.apps.push({ id: 'db', name: 'db', policies: [], destinations: [{ type: 'private', cidr: '10.0.9.0/24' }] });
    const check = (await checksOf())['uncovered-routes'];
    expect(check?.[4]).toBe('info');
    expect(check?.[2]).toContain('10.0.5.0/24 (prod)');
    expect(check?.[2]).not.toContain('10.0.9.7');
  });
});

describe('HostTunnelCheck', () => {
  async function ids(text: string): Promise<string[]> {
    const c = new Checks();
    const { network } = doctorWith({
      util: { run: fakeRun(() => [0, '']) },
      probe: { active: () => Effect.succeed(false) },
      deploy: { containers: () => Effect.succeed([]) },
    });
    await Effect.runPromise(network.cloudflared(config.resolve(Bun.TOML.parse(text) as Json), c));
    return c.items.map((i) => i.id);
  }

  test('private skips the host service', async () => {
    expect(await ids(BASE)).not.toContain('cloudflared');
  });

  test('public still checks it', async () => {
    expect(await ids(BASE.replace('team = "example"', 'team = "example"\nnetwork = "public"'))).toContain(
      'cloudflared',
    );
  });

  const QUIC = 'ERR Failed to dial a quic connection error="failed to dial to edge with quic: timeout"\n';
  const REGISTERED = 'INF Registered tunnel connection connIndex=0 protocol=http2\n';

  async function quic(log: string, protocol = 'auto'): Promise<(typeof Checks.prototype.items)[number] | undefined> {
    const c = new Checks();
    await Effect.runPromise(
      doctorWith().network.tunnelProtocol(resolve(undefined, { cloudflare__protocol: protocol }), c, log),
    );
    return c.items[0];
  }

  test('a tunnel stuck dialing QUIC is an error that names http2', async () => {
    const check = await quic(`INF Starting tunnel\n${QUIC.repeat(3)}`);
    expect(check?.ok).toBe(false);
    expect(check?.message).toContain('has not registered since');
    expect(check?.fix).toContain('[cloudflare] protocol = "http2"');
    expect((await quic(REGISTERED + QUIC))?.ok).toBe(false); // registered once, then lost it
  });

  test('QUIC that fell back and registered, or never failed, is fine', async () => {
    expect((await quic(QUIC + REGISTERED))?.ok).toBe(true);
    expect(await quic(REGISTERED)).toBeUndefined();
  });

  test('the tunnel runs the configured protocol, http2 by default', () => {
    expect(resolve().cloudflare.protocol).toBe('http2');
    expect((Effect.runSync(rendering.cloudflaredService(resolve()))['command'] as string[]).slice(0, 3)).toEqual([
      'tunnel',
      '--protocol',
      'http2',
    ]);
    const quic = Effect.runSync(rendering.cloudflaredService(resolve(undefined, { cloudflare__protocol: 'quic' })));
    const q = quic['command'] as string[];
    expect(q.slice(0, 3)).toEqual(['tunnel', '--protocol', 'quic']);
    expect(problems(undefined, { cloudflare__protocol: 'udp' })).toContain('[cloudflare] protocol must be');
    expect(install.stepEnv(resolve(), '/etc/agentlab/cluster.toml')['AGENTLAB_TUNNEL_PROTOCOL']).toBe('http2');
  });
});

const HTTPS = BASE.replace('team = "example"', 'team = "example"\nhttps = true').replace(
  'hub_domain = "agents-hub.example.com"',
  'hub_domain = "agents-hub.example.com"\npair_domain = "{id}-t3.example.com"',
);

describe('PrivateHttps', () => {
  let text: string;
  let cert: number | null;
  let redirected: [boolean, string];

  beforeEach(() => {
    text = HTTPS.replace('data = "/srv/agentlab"', `data = "${tmp}"`) + cloudflareSection();
    writeFileSync(configPath, text);
    cert = null; // nothing trusted yet, or the days the edge's certificate has left
    // the edge is never asked for real: where its address goes nowhere (a container), a probe waits out its timeout
    redirected = [true, ''];
    net = networkWith({
      probe: {
        edgeCertificate: () => Effect.succeed<[number | null, string]>([cert, 'no']),
        edgeRedirect: () => Effect.succeed(redirected),
      },
    });
  });

  async function finish(): Promise<Cluster> {
    const cfg = config.load(configPath);
    Effect.runSync(net.gate.save(cfg, 'key', 'k'.repeat(64)));
    await run(net.setup.finishHttps(cfg, new Plan(false), undefined, 0));
    return cfg;
  }

  const peopleApp = (): Json => fake.apps.find((a) => a['name'] === 'agentlab-test') ?? {};
  const ports = (): [string, string][] =>
    objs(peopleApp()['destinations'])
      .map((d): [string, string] => [String(d['hostname']), String(d['port_range'])])
      .sort((a, b) => a.join(' ').localeCompare(b.join(' ')));
  const portSet = (): Set<string> => new Set(ports().map(([, p]) => p));
  const live = (): boolean => existsSync(`${tmp}/secrets/gate/https-live`);
  const httpsOff = (): string =>
    text.replace('https = true', 'https = false').replace('pair_domain = "{id}-t3.example.com"', '');

  test('the config allows pair_domain only with https', () => {
    expect(problems(HTTPS)).toBe('');
    expect(problems(HTTPS.replace('https = true', 'https = false'))).toContain('pair_domain');
    expect(problems(HTTPS.replace('https = true', 'https = "yes"'))).toContain('https must be true or false');
    const pub = PUBLIC.replace('network = "public"', 'network = "public"\nhttps = true');
    expect(problems(pub)).toContain('https is for network = "private"');
    const cfg = resolve(HTTPS);
    expect(config.privateHttps(cfg) && cfg.auth.cloudflare.https).toBe(true);
    expect(resolve(BASE).auth.cloudflare.https).toBe(false);
  });

  test('the sign-in app and its client come first, then port 80 only until the certificate', async () => {
    await runSetup();
    const signIn = fake.apps.find((a) => a['name'] === 'agentlab-test sign-in') ?? {};
    const saas = signIn['saas_app'] as Json;
    expect([signIn['type'], saas['auth_type']]).toEqual(['saas', 'oidc']);
    expect([...(saas['redirect_uris'] as string[])].sort()).toEqual([
      'https://agents-hub.example.com/_agentlab/oidc/callback',
      'https://agents.example.com/_agentlab/oidc/callback',
    ]);
    expect(saas['scopes']).toEqual(['openid', 'email', 'profile']);
    expect(saas['grant_types']).toEqual(['authorization_code_with_pkce']);
    expect(objs(signIn['policies']).map((p) => p['id'])).toEqual(objs(peopleApp()['policies']).map((p) => p['id']));
    expect(signIn['allow_authenticate_via_warp']).toBe(true);
    const folder = `${tmp}/secrets/gate`;
    expect(readFileSync(`${folder}/oidc-client-id`, 'utf8')).toBe(String(saas['client_id']));
    expect(readFileSync(`${folder}/oidc-client-secret`, 'utf8')).toBe(`secret${String(saas['client_id']).slice(3)}`);
    expect(statSync(`${folder}/oidc-client-secret`).mode & 0o777).toBe(0o400);
    expect(fake.apps.indexOf(signIn)).toBe(0);
    expect(portSet()).toEqual(new Set(['80']));
    expect(live()).toBe(false);
    expect(fake.routes.map((r) => r['hostname'])).toContain('sara-t3.example.com');
  });

  test('port 443 and the redirect once the certificate is trusted', async () => {
    await runSetup();
    await finish();
    expect(portSet()).toEqual(new Set(['80']));
    expect(live()).toBe(false);
    cert = 89;
    await finish();
    expect(ports()).toEqual([
      ['agents-hub.example.com', '443'],
      ['agents-hub.example.com', '80'],
      ['agents.example.com', '443'],
      ['agents.example.com', '80'],
      ['omar-t3.example.com', '443'],
      ['sara-t3.example.com', '443'],
    ]);
    expect(live()).toBe(true);
    const before = fake.writes.length;
    cert = null;
    await runSetup();
    await finish();
    expect(fake.writes.slice(before)).toEqual([]);
  });

  test('a lost client secret means a new client, and the old one goes', async () => {
    await runSetup();
    fake.apps.push({ id: 'x', name: 'payroll', type: 'saas', saas_app: { client_id: 'theirs' } });
    unlinkSync(`${tmp}/secrets/gate/oidc-client-secret`);
    await runSetup();
    const names = fake.apps.map((a) => [a['name'], (a['saas_app'] as Json | undefined)?.['client_id']]);
    expect(names).toContainEqual(['payroll', 'theirs']);
    const signIns = names.filter(([n]) => n === 'agentlab-test sign-in').map(([, cid]) => cid);
    expect(signIns.length).toBe(1);
    expect(signIns[0]).not.toBe('cid1');
    expect(readFileSync(`${tmp}/secrets/gate/oidc-client-id`, 'utf8')).toBe(String(signIns[0]));
  });

  test("turning https off goes back to port 80, and removes only agentlab's sign-in", async () => {
    cert = 89;
    await runSetup();
    await finish();
    expect(live()).toBe(true);
    fake.apps.push({ id: 'x', name: 'payroll', type: 'saas', saas_app: { client_id: 'theirs' } });
    writeFileSync(configPath, httpsOff());
    await runSetup();
    expect(portSet()).toEqual(new Set(['80']));
    expect(fake.apps.map((a) => String(a['name'])).sort()).toEqual(['agentlab-test', 'payroll']);
    expect(live()).toBe(false);
  });

  async function cloudOf(cfg: Cluster) {
    return net.api.session(cfg, await run(net.api.open(cfg)), new Plan(false));
  }

  async function state(): Promise<HttpsState> {
    return httpsState(await run(net.gate.facts(await cloudOf(config.load(configPath)), fake.apps)));
  }

  test('the rollout moves one step at a time, and back', async () => {
    const moves: [string, string][] = [];
    const real = machine.moveTo;
    spyOn(machine, 'moveTo').mockImplementation(((m: machine.Moves<string>, from: string, to: string) => {
      if (m === (HTTPS_MACHINE as machine.Moves<string>)) moves.push([from, to]);
      return real(m, from, to);
    }) as typeof machine.moveTo);
    await runSetup();
    await finish();
    expect([await state(), moves]).toEqual(['sign_in', [['off', 'sign_in']]]);
    cert = 89;
    await finish();
    expect(await state()).toBe('live');
    expect(moves.slice(1)).toEqual([
      ['sign_in', 'port_443'],
      ['port_443', 'live'],
    ]);
    writeFileSync(configPath, httpsOff());
    await runSetup(); // the marker goes first (unchecked: always legal), then 443, then the sign-in app
    expect(await state()).toBe('off');
    expect(moves.slice(3)).toEqual([
      ['port_443', 'sign_in'],
      ['sign_in', 'off'],
    ]);
  });

  test('a step out of order is refused before it is made', async () => {
    cert = 89;
    await runSetup();
    await finish();
    const cfg = config.load(configPath);
    const cloud = await cloudOf(cfg);
    const writes = fake.writes.length;
    // while Access covers 443 and the gate redirects to it
    expect(await run(net.https.dropSignIn(cloud)).catch((e: unknown) => e)).toBeInstanceOf(IllegalStateError);
    cfg.auth.cloudflare.https = false;
    // 443 would go while the gate still redirects plain HTTP to it
    expect(await run(net.access.access(cloud)).catch((e: unknown) => e)).toBeInstanceOf(IllegalStateError);
    expect(fake.writes.slice(writes)).toEqual([]);
    expect(live()).toBe(true);
  });

  test('a sign-in app deleted by hand is a warning, and HTTPS stays put', async () => {
    await runSetup();
    fake.apps = fake.apps.filter((a) => a['name'] !== 'agentlab-test sign-in');
    cert = 89;
    const cfg = config.load(configPath);
    Effect.runSync(net.gate.save(cfg, 'key', 'k'.repeat(64)));
    const writes = fake.writes.length;
    const refusal = await run(Effect.flip(net.setup.finishHttps(cfg, new Plan(false))));
    expect(refusal).toBeInstanceOf(HttpsNotReady);
    expect(refusal.message).toBe('the sign-in app is missing; run `agentctl cloudflare setup`');
    OUT.warnings = [];
    await run(applyWith(net.util, { setup: net.setup }).host.finishHttps(cfg, new Plan(false)));
    expect(OUT.warnings).toEqual(['HTTPS is not ready: the sign-in app is missing; run `agentctl cloudflare setup`']);
    expect(fake.writes.slice(writes)).toEqual([]);
    expect(portSet()).toEqual(new Set(['80']));
    expect(live()).toBe(false);
  });

  test('HTTPS states and moves', () => {
    const states: string[] = [];
    for (const signIn of [false, true])
      for (const port443 of [false, true])
        for (const isLive of [false, true])
          states.push(httpsState({ sign_in: signIn, port_443: port443, live: isLive }));
    expect(states).toEqual(['off', 'broken', 'broken', 'broken', 'sign_in', 'broken', 'port_443', 'live']);
    const illegal: [HttpsState, HttpsState][] = [
      ['off', 'port_443'],
      ['sign_in', 'live'],
      ['live', 'sign_in'],
      ['port_443', 'off'],
    ];
    for (const [from, to] of illegal) expect(() => machine.moveTo(HTTPS_MACHINE, from, to)).toThrow(IllegalStateError);
    expect(machine.moveTo(HTTPS_MACHINE, 'broken', 'live')).toBe('live'); // setup repairs a hand-made mix
  });

  test('doctor reports the HTTPS pieces', async () => {
    const cfg = await runSetup();
    let checks = await checksOf(cfg);
    expect(checks['certificate-agents.example.com']?.[1]).toBe(false);
    expect(checks['certificate-agents.example.com']?.[4]).toBe('error');
    expect(checks['sign-in-app']?.[1]).toBe(true);
    expect(checks['https-port']?.[1]).toBe(false);
    expect(checks['gate-secrets']?.[1]).toBe(false);
    cert = 5;
    await finish();
    checks = await checksOf(cfg);
    expect(checks['certificate-agents.example.com']?.[1]).toBe(false);
    expect(checks['certificate-agents.example.com']?.[4]).toBe('warning');
    expect(checks['https-port']?.[1] && checks['gate-secrets']?.[1]).toBe(true);
    redirected = [false, 'HTTP 404 without a redirect'];
    checks = await checksOf(cfg);
    expect(checks['https-redirect-agents.example.com']?.[1]).toBe(false);
    expect(checks['https-redirect-agents.example.com']?.[2]).toContain('404');
    redirected = [true, ''];
    checks = await checksOf(cfg);
    expect(checks['https-redirect-agents.example.com']?.[1]).toBe(true);
  });

  test('plain HTTP has its own router next to the TLS one', () => {
    const routers = at(render.edge(resolve(HTTPS)), 'http', 'routers') as Record<string, Json>;
    expect(routers['in-agent']?.['entryPoints']).toEqual(['websecure']);
    expect(routers['in-agent']).toHaveProperty('tls');
    expect(routers['in-agent-http']?.['entryPoints']).toEqual(['ingress']);
    expect(routers['in-agent-http']).not.toHaveProperty('tls');
    expect(routers['in-agent-http']?.['middlewares']).toEqual(routers['in-agent']?.['middlewares']);
  });

  test('render serves 443 with a DNS-challenge certificate, and no token in compose', () => {
    const cfg = resolve(HTTPS);
    const edge = Effect.runSync(rendering.edgeService(cfg));
    const command = edge['command'] as string[];
    expect(command).toContain('--entrypoints.websecure.address=:443');
    expect(command).toContain('--certificatesresolvers.le.acme.dnschallenge.provider=cloudflare');
    expect(command.filter((c) => c.includes('httpchallenge'))).toEqual([]);
    expect(edge['ports']).toEqual([`127.0.0.1:${render.INGRESS_PORT}:80`]);
    expect(edge['environment']).toEqual({ CF_DNS_API_TOKEN_FILE: render.ACME_TOKEN });
    expect(edge['volumes']).toContain(`/srv/agentlab/secrets/cloudflare-api.token:${render.ACME_TOKEN}:ro`);
    expect(edge['volumes']).toContain('/srv/agentlab/edge-acme:/acme');
    expect(at(edge, 'networks', 'agentlab-edge', 'aliases')).toContain('sara-t3.example.com');
    const routers = at(render.edge(cfg), 'http', 'routers') as Record<string, Json>;
    expect(routers['in-agent']?.['entryPoints']).toEqual(['websecure']);
    expect(routers['in-agent']?.['tls']).toEqual({ certResolver: 'le', domains: [{ main: '*.example.com' }] });
    expect(routers['pair-sara']?.['entryPoints']).toEqual(['websecure']);
    expect(routers['pair-sara']?.['middlewares']).not.toContain('gate');
    const forward = at(render.edge(cfg), 'http', 'middlewares', 'gate', 'forwardAuth') as Json;
    expect(forward['authResponseHeaders']).toContain('X-Agentlab-Proof');
    const core = Effect.runSync(rendering.core(cfg)).services;
    expect(core['gate']?.['volumes']).toContain(`/srv/agentlab/secrets/gate:${render.GATE_SECRETS}:ro`);
    expect(at(core, 'gate', 'environment', 'GATE_SECRETS')).toBe(render.GATE_SECRETS);
    expect(core['cloudflared']?.['extra_hosts']).toContain('sara-t3.example.com:10.207.0.2');
  });

  test('plain private renders as before', () => {
    const cfg = resolve(BASE);
    const edge = Effect.runSync(rendering.edgeService(cfg));
    expect(edge['command']).not.toContain('--entrypoints.websecure.address=:443');
    expect(edge).not.toHaveProperty('environment');
    expect(at(render.edge(cfg), 'http', 'routers', 'in-agent')).not.toHaveProperty('tls');
  });

  test('every signed-in mode gives the gate its session key', async () => {
    // the gate signs X-Agentlab-Proof with it, and the hub trusts nothing else
    const gate = Effect.runSync(rendering.core(resolve(BASE))).services['gate'] ?? {};
    expect(at(gate, 'environment', 'GATE_SECRETS')).toBe(render.GATE_SECRETS);
    expect(gate['volumes']).toContain(`/srv/agentlab/secrets/gate:${render.GATE_SECRETS}:ro`);
    const local = resolve(BASE.replace('mode = "cloudflare-access"', 'mode = "none"'));
    expect(at(Effect.runSync(rendering.core(local)).services, 'gate', 'environment')).not.toHaveProperty(
      'GATE_SECRETS',
    );
    const createsTheKey = async (cfg: Cluster): Promise<boolean> => {
      OUT.changes = [];
      await run(applyWith().files.coreFiles(cfg, new Plan(true)));
      return OUT.changes.map((c) => c.change).includes("create the gate's session key");
    };
    expect(await createsTheKey(resolve(BASE))).toBe(true);
    expect(await createsTheKey(local)).toBe(false);
  });

  test('setup writes https and the T3 names for private', () => {
    const answers = {
      reach: 'cloudflare',
      admin: 'boss@example.com',
      domain: 'agents.example.com',
      hub_domain: 'agents-hub.example.com',
      network: 'private',
      https: true,
      zone: 'example.com',
      allow_domains: [],
      agents: [['boss@example.com', 'boss']],
      storage: 'shared',
      android: false,
      deploy: 'compose',
      isolation: 'sysbox',
      name: 'test',
      tailscale: false,
    } as unknown as Answers;
    const cfg = config.resolve(Bun.TOML.parse(tomlText(answers)) as Json);
    expect(config.privateHttps(cfg)).toBe(true);
    expect(cfg.agents[0]?.pair_host).toBe('boss-t3.example.com');
  });
});
