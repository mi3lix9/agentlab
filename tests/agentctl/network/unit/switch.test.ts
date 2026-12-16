// Ported from cli/tests/test_cli.py: SafeSwitch (moving between public and private names without a moment where nobody
// gets in). The WSL host's Windows tasks are in wslhost.test.ts.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Effect } from 'effect';
import { ApiError } from '#agentctl/src/features/network/errors.ts';
import { refused } from '#agentctl/src/features/network/utils/permissions.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { Needs, Plan } from '#agentctl/src/core/util.ts';
import { FakeCloudflare } from '#tests/agentctl/support/fake-cloudflare.ts';
import { BASE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { networkWith, type Network } from '#tests/agentctl/support/network.ts';

type Json = Record<string, unknown>;

const run = Effect.runPromise;

let tmp: string;
let done: () => void;
let net: Network;

beforeEach(() => {
  [tmp, done] = tempDir();
  net = networkWith();
  quiet();
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

describe('SafeSwitch', () => {
  let configPath: string;
  let privateText: string;
  let publicText: string;
  let fake: FakeCloudflare;

  async function go(text: string, dry = false): Promise<void> {
    writeFileSync(configPath, text);
    await run(net.setup.setup(config.load(configPath), new Plan(dry), configPath));
  }

  async function needs(text: string, dry = false): Promise<string> {
    try {
      await go(text, dry);
    } catch (error) {
      if (error instanceof Needs) return error.message;
      throw error;
    }
    throw new Error('it did not stop');
  }

  beforeEach(async () => {
    mkdirSync(`${tmp}/secrets`);
    writeFileSync(`${tmp}/secrets/cf.token`, 'api-token');
    configPath = `${tmp}/cluster.toml`;
    privateText =
      BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) +
      `\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "${tmp}/secrets/cf.token"\n`;
    publicText = privateText.replace('team = "example"', 'team = "example"\nnetwork = "public"');
    fake = new FakeCloudflare();
    spyOn(globalThis, 'fetch').mockImplementation(fake.fetch as typeof fetch);
    await go(publicText);
    fake.writes.length = 0;
    fake.calls.length = 0;
  });

  function publicStillWorks(): void {
    const conf = fake.configs['t1']?.['config'] as Json;
    expect((conf['ingress'] as Json[]).some((r) => r['hostname'])).toBe(true);
    expect(fake.dns.length).toBeGreaterThan(0);
  }

  const peopleApp = (): Json => fake.apps.find((a) => a['name'] === 'agentlab-test') ?? {};
  const index = (pred: (w: [string, string]) => boolean): number => fake.writes.findIndex(pred);

  test('a missing permission stops before any change', async () => {
    fake.denied = new Set(['/zerotrust/routes']);
    const message = await needs(privateText);
    expect(message).toContain('Cloudflare One Networks');
    expect(message).toContain('keeps working');
    expect(fake.writes).toEqual([]);
    publicStillWorks();
  });

  test('the dry run shows the same gaps', async () => {
    fake.denied = new Set(['/devices/settings']);
    expect(await needs(privateText, true)).toContain('Zero Trust → Edit');
    expect(fake.writes).toEqual([]);
  });

  test("the token's own permissions catch a read-only grant", async () => {
    fake.ownGroups = ['DNS Write', 'Access: Apps and Policies Write', 'Cloudflare One Connector Read'];
    expect(await needs(privateText)).toContain('can read but not change');
    expect(fake.writes).toEqual([]);
  });

  test('a refused edit mid-run is exit 2, and leaves public working', async () => {
    fake.deniedWrites = new Set(['/zerotrust/routes']);
    expect(await needs(privateText)).toContain('Cloudflare refused to route');
    publicStillWorks();
  });

  test('the gateway proxy, off, is turned on and never off', async () => {
    fake.settings = { gateway_proxy_enabled: false, gateway_udp_proxy_enabled: false, other: 'kept' };
    await go(privateText);
    expect(fake.settings).toEqual({ gateway_proxy_enabled: true, gateway_udp_proxy_enabled: true, other: 'kept' });
    const before = fake.writes.length;
    await go(privateText);
    expect(fake.writes.slice(before)).not.toContainEqual(['PATCH', '/accounts/acc/devices/settings']);
  });

  test('the client session duration is set only while it has none', async () => {
    fake.org = { auth_domain: 'example.cloudflareaccess.com', name: 'acme', created_at: 'x' };
    await go(privateText);
    expect(fake.org['warp_auth_session_duration']).toBe('24h');
    expect(fake.org['name']).toBe('acme');
    expect(fake.org).not.toHaveProperty('allow_authenticate_via_warp');
    fake.org['warp_auth_session_duration'] = '8h';
    const before = fake.writes.length;
    await go(privateText);
    expect(fake.org['warp_auth_session_duration']).toBe('8h');
    expect(
      fake.writes
        .slice(before)
        .filter(([, p]) => p.endsWith('/access/organizations'))
        .map(([m]) => m),
    ).not.toContain('PUT');
  });

  test('no permission to set it stops before anything else', async () => {
    delete fake.org['warp_auth_session_duration'];
    fake.deniedWrites = new Set(['/access/organizations']);
    expect(await needs(privateText)).toContain('Access: Organizations → Edit');
    expect(fake.writes).toEqual([['PUT', '/accounts/acc/access/organizations']]);
    publicStillWorks();
  });

  test('people may enroll the client, and other policies stay', async () => {
    await go(privateText);
    const ours = fake.policies.find((p) => p['name'] === 'agentlab-test')?.['id'];
    expect(fake.enroll['policies']).toEqual([
      { id: 'db', precedence: 1 },
      { id: ours, precedence: 2 },
    ]);
    expect(fake.enroll['type']).toBe('warp');
    const before = fake.writes.length;
    await go(privateText);
    expect(fake.writes.slice(before)).not.toContainEqual(['PUT', '/accounts/acc/access/apps/enroll']);
  });

  test("Cloudflare's 12130 anyway is exit 2, not a failure", async () => {
    delete fake.org['warp_auth_session_duration'];
    net = networkWith({
      permissions: { preflight: () => Effect.succeed([]) },
      client: { prerequisites: () => Effect.void },
    });
    expect(await needs(privateText)).toContain('session duration');
    publicStillWorks();
  });

  test('an account that allows client sign-in everywhere needs no per-app flag', async () => {
    fake.org['allow_authenticate_via_warp'] = true;
    fake.refuseAppFlag = true;
    await go(privateText);
    expect(peopleApp()['allow_authenticate_via_warp']).toBeFalsy();
    const checks = Object.fromEntries(
      (await run(net.checks.clientOnly(config.load(configPath)))).map((c) => [c[0], c[1]]),
    );
    expect(checks['client-sign-in']).toBe(true);
  });

  test('a private app sends no public domain', async () => {
    await go(privateText);
    expect(peopleApp()).not.toHaveProperty('domain');
    expect((peopleApp()['destinations'] as Json[]).every((d) => d['type'] === 'private')).toBe(true);
  });

  test('an invalid request is not mistaken for the session duration', () => {
    const e = new ApiError({
      message: 'HTTP 400 [{"code": 12130, "message": "access.api.error.invalid_request: x"}]',
      status: 400,
    });
    expect(refused(e, 'update Access application')).toBeNull();
  });

  test("a refusal shows Cloudflare's own words", async () => {
    fake.refuseAppFlag = true;
    const message = await needs(privateText);
    expect(message).toContain('Cloudflare said:');
    expect(message).toContain('12130');
  });

  test('routes and the app come before the switch, and DNS last', async () => {
    await go(privateText);
    const route = index(([m, p]) => m === 'POST' && p.endsWith('/routes/hostname'));
    const app = index(([m, p]) => p.includes('/access/apps/') && m === 'PUT');
    const sw = index(([, p]) => p.endsWith('/configurations'));
    const dns = fake.writes.flatMap(([m, p], i) => (p.includes('/dns_records/') && m === 'DELETE' ? [i] : []));
    expect(route).toBeGreaterThanOrEqual(0);
    expect(route).toBeLessThan(sw);
    expect(app).toBeGreaterThanOrEqual(0);
    expect(app).toBeLessThan(sw);
    expect(dns.length).toBeGreaterThan(0);
    expect(Math.min(...dns)).toBeGreaterThan(sw);
  });

  test('a half-switched state from an earlier run finishes on the next run', async () => {
    fake.configs['t1'] = { config: { ingress: [{ service: 'http_status:404' }], 'warp-routing': { enabled: true } } };
    for (const host of ['agents.example.com', 'agents-hub.example.com'])
      fake.routes.push({ id: host, hostname: host, tunnel_id: 't1', comment: 'agentlab-test' });
    fake.dns.length = 0;
    delete fake.org['warp_auth_session_duration'];
    fake.deniedWrites = new Set(['/access/organizations']);
    expect(await needs(privateText)).toContain('not reachable');
    fake.deniedWrites = new Set();
    await go(privateText);
    const app = peopleApp();
    expect(new Set((app['destinations'] as Json[]).map((d) => d['type']))).toEqual(new Set(['private']));
    expect(app['allow_authenticate_via_warp']).toBe(true);
    expect((fake.configs['t1']['config'] as Json)['ingress']).toEqual([{ service: 'http_status:404' }]);
  });

  test('back to public makes DNS first, and drops only our routes', async () => {
    await go(privateText);
    fake.routes.push({ id: 'prod', hostname: 'db.example.com', tunnel_id: 'x', comment: 'prod' });
    fake.writes.length = 0;
    await go(publicText);
    const dns = index(([m, p]) => p.endsWith('/dns_records') && m === 'POST');
    const sw = index(([, p]) => p.endsWith('/configurations'));
    const drop = fake.writes.flatMap(([m, p], i) => (p.includes('/routes/hostname/') && m === 'DELETE' ? [i] : []));
    expect(dns).toBeGreaterThanOrEqual(0);
    expect(dns).toBeLessThan(sw);
    expect(Math.min(...drop)).toBeGreaterThan(sw);
    expect(fake.routes.map((r) => r['id'])).toEqual(['prod']);
  });
});
