// Ported from cli/tests/test_cli.py's Cloudflare class: `cloudflare setup` against a fake account, token probes and the
// people policy.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { stamp } from '#agentctl/src/features/network/utils/gateway.ts';
import { PERMISSIONS } from '#agentctl/src/features/network/utils/permissions.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { Checks } from '#agentctl/src/features/stacks/utils/health.ts';
import * as tomledit from '#agentctl/src/core/utils/tomledit.ts';
import { Failed, OUT, Plan } from '#agentctl/src/core/util.ts';
import { ApiError, NetworkApiService } from '#agentctl/src/features/network/index.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { FakeCloudflare } from '#tests/agentctl/support/fake-cloudflare.ts';
import { PUBLIC, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { networkWith, type Network } from '#tests/agentctl/support/network.ts';

const run = Effect.runPromise;

let tmp: string;
let done: () => void;
let configPath: string;
let fake: FakeCloudflare;
let text: string;
let net: Network;

beforeEach(() => {
  [tmp, done] = tempDir();
  net = networkWith();
  mkdirSync(`${tmp}/secrets`);
  writeFileSync(`${tmp}/secrets/cf.token`, 'api-token');
  configPath = `${tmp}/cluster.toml`;
  text =
    PUBLIC.replace('data = "/srv/agentlab"', `data = "${tmp}"`).replace(
      'hub_domain = "agents-hub.example.com"',
      'hub_domain = "agents-hub.example.com"\npair_domain = "{id}-t3.example.com"',
    ) + `\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "${tmp}/secrets/cf.token"\n`;
  writeFileSync(configPath, text);
  fake = new FakeCloudflare();
  spyOn(globalThis, 'fetch').mockImplementation(fake.fetch as typeof fetch);
  quiet();
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

async function runSetup(dry = false): Promise<config.Cluster> {
  const cfg = config.load(configPath);
  await run(net.setup.setup(cfg, new Plan(dry), configPath));
  return cfg;
}

async function failure(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof Failed || error instanceof ApiError) return error.message;
    throw error;
  }
  throw new Error('it did not fail');
}

const sorted = (xs: string[]): string[] => [...xs].sort((a, b) => a.localeCompare(b));
// The emails a policy lets in, and the hostnames an app covers, sorted.
const emails = (policy?: Record<string, unknown>): string[] =>
  sorted(((policy?.['include'] ?? []) as { email: { email: string } }[]).map((i) => i.email.email));
const uris = (app?: Record<string, unknown>): string[] =>
  sorted(((app?.['destinations'] ?? []) as { uri: string }[]).map((d) => d.uri));

describe('Cloudflare', () => {
  test('setup builds everything and records the audience', async () => {
    await runSetup();
    expect(config.load(configPath).auth.cloudflare.audience).toBe('aud1');
    const tunnel = fake.configs['t1']?.['config'] as Record<string, unknown>;
    const ingress = tunnel['ingress'] as Record<string, unknown>[];
    expect(ingress.at(-1)).toEqual({ service: 'http_status:404' });
    const hosts = new Set(ingress.slice(0, -1).map((r) => r['hostname']));
    expect(hosts).toEqual(
      new Set(['agents.example.com', 'agents-hub.example.com', 'sara-t3.example.com', 'omar-t3.example.com']),
    );
    expect(new Set(fake.dns.map((r) => r['name']))).toEqual(hosts);
    expect(fake.dns.every((r) => r['proxied'] && r['content'] === 't1.cfargotunnel.com')).toBe(true);
    const [people, appsPolicy] = fake.policies;
    expect(emails(people)).toEqual(['boss@example.com', 'omar@example.com', 'sara@example.com']);
    expect(appsPolicy?.['decision']).toBe('bypass');
    const [peopleApp, appsApp] = fake.apps;
    expect(uris(peopleApp)).toEqual(['agents-hub.example.com', 'agents.example.com']);
    expect(uris(appsApp)).toEqual(['omar-t3.example.com', 'sara-t3.example.com']);
    expect(readFileSync(`${tmp}/secrets/cloudflare-tunnel.token`, 'utf8')).toBe('tunnel-token');
  });

  test('a second run changes nothing', async () => {
    await runSetup();
    const before = fake.writes.length;
    await runSetup();
    expect(fake.writes.slice(before)).toEqual([]);
  });

  test('a dry run writes nothing', async () => {
    await runSetup(true);
    expect(fake.writes).toEqual([]);
    expect(OUT.changes.some((c) => c.change.includes('create tunnel'))).toBe(true);
  });

  test('login_method pins the people app to it', async () => {
    writeFileSync(configPath, text.replace('team = "example"', 'team = "example"\nlogin_method = "google workspace"'));
    await runSetup();
    const peopleApp = fake.apps[0];
    expect([peopleApp?.['allowed_idps'], peopleApp?.['auto_redirect_to_identity']]).toEqual([['g1'], true]);
    expect(peopleApp?.['name']).toBe('agentlab-test');
    expect(fake.policies[0]?.['name']).toBe('agentlab-test');
  });

  test('without login_method every method is offered', async () => {
    writeFileSync(configPath, text.replace('team = "example"', 'team = "example"\nlogin_method = "google workspace"'));
    await runSetup();
    writeFileSync(configPath, text);
    await runSetup();
    const peopleApp = fake.apps.find((a) => a['name'] === 'agentlab-test');
    expect([peopleApp?.['allowed_idps'], peopleApp?.['auto_redirect_to_identity']]).toEqual([[], false]);
  });

  test('an unknown login_method names the real ones', async () => {
    writeFileSync(configPath, text.replace('team = "example"', 'team = "example"\nlogin_method = "Okta"'));
    expect(await failure(() => runSetup())).toContain("'Google Workspace', 'One-time PIN'");
  });

  test('other Access apps and policies are left alone', async () => {
    fake.apps.push({ id: 'x1', name: 'payroll', destinations: [{ uri: 'pay.example.com' }] });
    fake.policies.push({ id: 'xp', name: 'staff', decision: 'allow', include: [] });
    const before = structuredClone([fake.apps[0], fake.policies[0]]);
    await runSetup();
    await runSetup();
    expect([fake.apps[0], fake.policies[0]]).toEqual(before);
    expect(fake.writes.filter(([, p]) => p.endsWith('/x1') || p.endsWith('/xp'))).toEqual([]);
  });

  test('allow_domains join the people policy and stay', async () => {
    writeFileSync(configPath, text.replace('[auth]\n', '[auth]\nallow_domains = ["example.com"]\n'));
    await runSetup();
    const include = fake.policies[0]?.['include'] as unknown[];
    expect(include).toContainEqual({ email_domain: { domain: 'example.com' } });
    expect(include).toContainEqual({ email: { email: 'sara@example.com' } });
    const writes = fake.writes.length;
    await runSetup();
    expect(fake.writes).toHaveLength(writes);
  });

  const probe = (): Promise<[string, boolean][] | null> => run(net.permissions.probe(config.load(configPath)));
  const lacking = async (): Promise<string[]> => ((await probe()) ?? []).filter(([, ok]) => !ok).map(([n]) => n);

  test('token probes report what it lacks', async () => {
    expect(Object.fromEntries((await probe()) ?? [])).toEqual({ tunnels: true, dns: true, access: true, idps: true });
    fake.token = 'account';
    expect(await lacking()).toEqual([]);
    for (const [fragment, name] of [
      ['/cfd_tunnel', 'tunnels'],
      ['/access/apps', 'access'],
      ['/identity_providers', 'idps'],
      ['/dns_records', 'dns'],
    ] as const) {
      fake.denied = new Set([fragment]);
      expect(await lacking()).toEqual([name]);
    }
    fake.denied = new Set(['/zones']);
    expect(await lacking()).toEqual(['dns']);
    expect(fake.writes).toEqual([]);
  });

  test('the organization is probed only when the team is unknown', async () => {
    const cfg = config.load(configPath);
    cfg.auth.cloudflare.team = '';
    // discovery would find the team from the organization
    const real = NetworkApiService.make(utilWith());
    net = networkWith({ api: { open: () => Effect.succeed(real.client('api-token')) } });
    expect(await run(net.permissions.probe(cfg))).toContainEqual(['org', true]);
    fake.denied = new Set(['/access/organizations']);
    expect(await run(net.permissions.probe(cfg))).toContainEqual(['org', false]);
    net = networkWith();
    expect(Object.keys(Object.fromEntries((await probe()) ?? []))).not.toContain('org');
    expect(PERMISSIONS.org).toContain('Access: Organizations');
  });

  test('a refused token is one clear problem', async () => {
    fake.token = 'bad';
    expect(await probe()).toBeNull();
    const cfg = config.load(configPath);
    const { network } = doctorWith();
    let checks = new Checks();
    await Effect.runPromise(network.cloudflareToken(cfg, checks));
    expect(checks.items.map((c) => [c.id, c.ok])).toEqual([['cloudflare-token', false]]);
    fake.token = 'user';
    fake.denied = new Set(['/identity_providers']);
    checks = new Checks();
    await Effect.runPromise(network.cloudflareToken(cfg, checks));
    const failed = checks.items.filter((c) => !c.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]?.message).toContain('Access: Identity Providers → Read');
    expect(failed[0]?.fix).toContain('Access: Identity Providers → Read');
  });

  test('the people policy follows the agents', async () => {
    await runSetup();
    const cfg = config.loads(tomledit.removeAgent(readFileSync(configPath, 'utf8'), 'omar'));
    await run(net.setup.syncPeople(cfg, new Plan(false)));
    expect(emails(fake.policies[0])).toEqual(['boss@example.com', 'sara@example.com']);
  });
});

test('a rule spec keeps the stamp it had when it was written as Python wrote it', () => {
  const identity = 'any(identity.email[*] in {"a@x.io" "é@x.io"})';
  const spec = {
    filters: ['l4'],
    action: 'allow',
    traffic: 'net.dst.ip == 1.2.3.4 and net.dst.port in {80 443}',
    identity,
  };
  expect(stamp(spec)).toBe('3d238f2006a0');
});
