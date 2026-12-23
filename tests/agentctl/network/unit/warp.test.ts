// The T3 desktop over Cloudflare's private network: its frontend on the edge's address (`10.207.0.2`) and the hub on the
// edge's second address, both plain http on port 80, reached over WARP. Setup makes their tunnel IP routes, Access
// destinations, Gateway rule and device-profile entries, each only agentlab's own and each printed, and doctor says what
// is missing (against a fake account).
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, writeFileSync } from 'node:fs';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { FRONTEND_ENTRY } from '#agentctl/src/features/network/utils/names.ts';
import type { Fact } from '#agentctl/src/features/network/utils/types.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { FakeCloudflare } from '#tests/agentctl/support/fake-cloudflare.ts';
import { BASE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { networkWith, type Network } from '#tests/agentctl/support/network.ts';

type Json = Record<string, unknown>;

const run = Effect.runPromise;
const EDGE = '10.207.0.2/32';
const HUB = '10.207.253.2/32';
const BOTH = [EDGE, HUB];
const ROUTE_COMMENT = 'agentlab-test';
const RULE =
  '(net.dst.ip == 10.207.0.2 and net.dst.port in {80 443}) or (net.dst.ip == 10.207.253.2 and net.dst.port == 80)';
const RULE_OFF = 'net.dst.ip == 10.207.0.2 and net.dst.port in {80 443}';

let tmp: string;
let done: () => void;
let configPath: string;
let fake: FakeCloudflare;
let net: Network;
let text: string;

beforeEach(() => {
  [tmp, done] = tempDir();
  mkdirSync(`${tmp}/secrets`);
  writeFileSync(`${tmp}/secrets/cf.token`, 'api-token');
  configPath = `${tmp}/cluster.toml`;
  // the edge as before its first certificate: answered at once, never a real connection to its address
  net = networkWith({
    probe: {
      edgeCertificate: () => Effect.succeed([null, 'no certificate yet'] as [number | null, string]),
      edgeRedirect: () => Effect.succeed([false, 'no certificate yet'] as [boolean, string]),
    },
  });
  fake = new FakeCloudflare();
  spyOn(globalThis, 'fetch').mockImplementation(fake.fetch as typeof fetch);
  quiet();
  // private network with private HTTPS: the route needs it
  text =
    BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`).replace(
      'team = "example"',
      'team = "example"\nhttps = true',
    ) + `\n[cloudflare]\naccount_id = "acc"\nzone = "example.com"\napi_token_file = "${tmp}/secrets/cf.token"\n`;
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

const objs = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const withFrontend = (extra = ''): void => {
  writeFileSync(configPath, `${text}\n[hub]\nt3_frontend_warp = true\n${extra}`);
};
const withoutFrontend = (): void => {
  writeFileSync(configPath, text);
};

async function runSetup(plan = new Plan(false)): Promise<Cluster> {
  const cfg = config.load(configPath);
  await run(net.setup.setup(cfg, plan, configPath));
  return cfg;
}

// the message setup stopped with, '' when it did not stop
async function failure(): Promise<string> {
  try {
    await runSetup();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return '';
}

async function checks(): Promise<Record<string, Fact>> {
  return Object.fromEntries((await run(net.checks.clientOnly(config.load(configPath)))).map((c) => [c[0], c]));
}

const frontendFacts = (all: Record<string, Fact>): Record<string, boolean> =>
  Object.fromEntries(
    Object.entries(all)
      .filter(([id]) => id.startsWith('frontend-'))
      .map(([id, c]) => [id, c[1]]),
  );

const routesOf = (): Json[] => fake.ipRoutes.filter((r) => BOTH.includes(String(r['network'])));
const destinations = (): Json[] => objs(fake.apps.find((a) => a['name'] === 'agentlab-test')?.['destinations']);
const cidrs = (): Json[] => destinations().filter((d) => d['cidr']);
const rule = (): string => String(fake.gateway.find((r) => String(r['name']).startsWith('agentlab-test'))?.['traffic']);
const entries = (profile: Json | undefined): Json[] => objs(profile?.['include']).filter((e) => e['address']);
const said = (): string[] => OUT.changes.map((c) => c.change);

// an account whose default profile sends everything it lists through the client (Include mode)
function includeMode(): void {
  fake.profile = { default: true, include: [{ host: 'intranet.example.com' }] };
}

describe('setup with the route on', () => {
  beforeEach(() => {
    withFrontend();
    includeMode();
  });

  test('routes both addresses over the tunnel, by agentlab’s comment, on the default network', async () => {
    await runSetup();
    expect(routesOf()).toEqual([
      { id: 'ip1', network: EDGE, tunnel_id: 't1', comment: ROUTE_COMMENT },
      { id: 'ip2', network: HUB, tunnel_id: 't1', comment: ROUTE_COMMENT },
    ]);
  });

  test('the Access application also covers both addresses on port 80, beside the names', async () => {
    await runSetup();
    expect(cidrs()).toEqual([
      { type: 'private', cidr: EDGE, port_range: '80' },
      { type: 'private', cidr: HUB, port_range: '80' },
    ]);
    expect(
      destinations()
        .filter((d) => d['hostname'])
        .map((d) => d['port_range']),
    ).toEqual(['80', '80']);
    expect(fake.apps.find((a) => a['name'] === 'agentlab-test')?.['allow_authenticate_via_warp']).toBe(true);
  });

  test('Gateway’s allow rule lets the edge’s names through as before, and the hub’s address on port 80', async () => {
    await runSetup();
    expect(rule()).toBe(RULE);
  });

  test('Include-mode profiles list both addresses, described as agentlab’s; Exclude-mode ones are never edited', async () => {
    const own = { host: 'intranet.example.com' };
    fake.profile = { default: true, include: [own] };
    fake.profiles = [{ policy_id: 'ops', name: 'Ops', exclude: [{ address: '10.0.0.0/8' }] }];
    await runSetup();
    expect(entries(fake.profile)).toEqual(BOTH.map((address) => ({ address, description: FRONTEND_ENTRY })));
    expect(objs(fake.profile['include']).slice(0, 1)).toEqual([own]);
    expect(fake.profiles[0]).not.toHaveProperty('include');
    expect(fake.profiles[0]?.['exclude']).toEqual([{ address: '10.0.0.0/8' }]);
  });

  test('an Include entry that already covers an address is enough for it', async () => {
    fake.profile = { default: true, include: [{ address: '10.207.0.0/16', description: 'company network' }] };
    await runSetup();
    expect(entries(fake.profile)).toEqual([{ address: '10.207.0.0/16', description: 'company network' }]);
    fake.profile = { default: true, include: [{ address: '10.207.0.2/32', description: 'mine' }] };
    await runSetup();
    expect(entries(fake.profile).map((e) => e['address'])).toEqual([EDGE, HUB]);
  });

  test('prints every change it makes: each route, destination, rule and profile entry', async () => {
    await runSetup();
    const lines = said().join('\n');
    expect(lines).toContain(`route ${EDGE} over the tunnel`);
    expect(lines).toContain(`route ${HUB} over the tunnel`);
    expect(lines).toMatch(/Access application.*add destination 10\.207\.0\.2\/32 port 80/);
    expect(lines).toMatch(/Access application.*add destination 10\.207\.253\.2\/32 port 80/);
    expect(lines).toContain('add the Gateway rule');
    expect(lines).toContain(`add ${EDGE}, ${HUB} to the Include list of the default device profile`);
  });

  test('a second run changes nothing, and prints nothing', async () => {
    await runSetup();
    const before = fake.writes.length;
    quiet();
    await runSetup();
    expect(fake.writes.slice(before)).toEqual([]);
    expect(said().filter((c) => /route|destination|Gateway|Include/.test(c))).toEqual([]);
  });

  test('a dry run reads and writes nothing', async () => {
    await runSetup(new Plan(true));
    expect(fake.writes).toEqual([]);
  });

  test('someone else’s route for either address stops setup, and is left alone', async () => {
    fake.ipRoutes.push({ id: 'theirs', network: HUB, tunnel_id: 'other', comment: 'the shop' });
    expect(await failure()).toContain(`${HUB} already has a tunnel route that is not agentlab's`);
    expect(fake.ipRoutes.filter((r) => r['id'] === 'theirs')).toHaveLength(1);
  });

  test('agentlab’s own route to another tunnel is replaced', async () => {
    fake.ipRoutes.push({ id: 'old', network: EDGE, tunnel_id: 'gone', comment: ROUTE_COMMENT });
    await runSetup();
    expect(routesOf().map((r) => [r['network'], r['tunnel_id'], r['comment']])).toEqual([
      [EDGE, 't1', ROUTE_COMMENT],
      [HUB, 't1', ROUTE_COMMENT],
    ]);
  });

  test('a token that may not manage tunnel IP routes is told which permission to add', async () => {
    fake.denied.add('/teamnet/routes');
    const error = await failure();
    expect(error).toContain('may not manage tunnel IP routes');
    expect(error).toContain('Cloudflare One Networks');
  });
});

describe('a deployed install with the old route (the frontend on its own port)', () => {
  beforeEach(() => {
    withFrontend();
    includeMode();
  });

  // what an earlier setup left: the edge's address on the frontend port in Access and Gateway, its route and profile entry
  async function oldWay(): Promise<void> {
    await runSetup();
    const app = fake.apps.find((a) => a['name'] === 'agentlab-test') ?? {};
    app['destinations'] = [
      ...objs(app['destinations']).filter((d) => !d['cidr']),
      { type: 'private', cidr: EDGE, port_range: '8444' },
    ];
    fake.gateway = fake.gateway.map((r) => ({
      ...r,
      description: 'made by agentlab (0123456789ab); agentctl cloudflare setup keeps it in step',
      traffic: 'net.dst.ip == 10.207.0.2 and net.dst.port in {80 443 8444}',
    }));
    fake.ipRoutes = fake.ipRoutes.filter((r) => r['network'] === EDGE);
    fake.profile = {
      default: true,
      include: [{ host: 'intranet.example.com' }, { address: EDGE, description: FRONTEND_ENTRY }],
    };
  }

  test('doctor names the old port, and setup removes it and the Gateway port, touching nothing else', async () => {
    await oldWay();
    const all = await checks();
    expect(all['frontend-port']?.[1]).toBe(false);
    expect(all['frontend-port']?.[2]).toContain(`${EDGE.replace('/32', '/32')} on port 8444`);
    expect(all['frontend-access']?.[1]).toBe(false);
    expect(all['frontend-gateway']?.[1]).toBe(false);
    quiet();
    await runSetup();
    expect(said().join('\n')).toContain('remove destination 10.207.0.2/32 port 8444');
    expect(cidrs()).toEqual([
      { type: 'private', cidr: EDGE, port_range: '80' },
      { type: 'private', cidr: HUB, port_range: '80' },
    ]);
    expect(rule()).toBe(RULE);
    expect(routesOf().map((r) => r['network'])).toEqual([EDGE, HUB]);
    expect(entries(fake.profile).map((e) => e['address'])).toEqual([EDGE, HUB]);
    expect(frontendFacts(await checks())).toMatchObject({ 'frontend-port': true, 'frontend-access': true });
  });

  test('a config that still sets the old port keeps working, and doctor says to switch', async () => {
    writeFileSync(configPath, `${text}\n[hub]\nt3_frontend_https_port = 8444\n`);
    await runSetup();
    expect(routesOf()).toHaveLength(2);
    const note = (await checks())['frontend-config'];
    expect(note?.[1]).toBe(false);
    expect(note?.[2]).toContain('t3_frontend_https_port');
    expect(note?.[3]).toContain('t3_frontend_warp = true');
    expect(note?.[4]).toBe('warning');
  });

  test('without private HTTPS the route is off, and doctor says what to use instead', async () => {
    writeFileSync(configPath, `${text.replace('https = true', 'https = false')}\n[hub]\nt3_frontend_warp = true\n`);
    const all = await checks();
    expect(all['frontend-config']?.[2]).toContain('[auth.cloudflare] https = true');
    expect(Object.keys(all).filter((id) => id.startsWith('frontend-') && id !== 'frontend-config')).toEqual([]);
  });
});

describe('setup with the route off', () => {
  beforeEach(() => {
    withoutFrontend();
    includeMode();
  });

  test('makes none of it, and asks a token that never needed the route for nothing', async () => {
    fake.denied.add('/teamnet/routes');
    await runSetup();
    expect(fake.ipRoutes).toEqual([]);
    expect(cidrs()).toEqual([]);
    expect(rule()).toBe(RULE_OFF);
    expect(entries(fake.profile)).toEqual([]);
    expect(Object.keys(await checks()).filter((id) => id.startsWith('frontend-'))).toEqual([]);
  });

  test('turning it off removes only what agentlab made for it', async () => {
    withFrontend();
    fake.ipRoutes.push(
      { id: 'theirs', network: '10.99.0.0/24', tunnel_id: 'other', comment: 'the shop' },
      { id: 'mine-other', network: '10.98.0.0/24', tunnel_id: 't1', comment: ROUTE_COMMENT },
    );
    fake.profile = {
      default: true,
      include: [{ host: 'intranet.example.com' }, { address: '10.50.0.0/16', description: 'someone else' }],
    };
    await runSetup();
    expect(routesOf()).toHaveLength(2);
    expect(entries(fake.profile).map((e) => e['address'])).toEqual(['10.50.0.0/16', EDGE, HUB]);

    withoutFrontend();
    quiet();
    await runSetup();
    expect(fake.ipRoutes.map((r) => String(r['id'])).sort((a, b) => a.localeCompare(b))).toEqual([
      'mine-other',
      'theirs',
    ]);
    expect(entries(fake.profile)).toEqual([{ address: '10.50.0.0/16', description: 'someone else' }]);
    expect(cidrs()).toEqual([]);
    expect(rule()).toBe(RULE_OFF);
    expect(said().join('\n')).toContain(`remove ${EDGE}, ${HUB} from the Include list of the default device profile`);
  });

  test('an entry a person made for an address, without agentlab’s description, stays', async () => {
    fake.profile = { default: true, include: [{ host: 'a.example.com' }, { address: EDGE, description: 'mine' }] };
    await runSetup();
    expect(entries(fake.profile)).toEqual([{ address: EDGE, description: 'mine' }]);
  });
});

describe('doctor', () => {
  beforeEach(async () => {
    withFrontend();
    includeMode();
    await runSetup();
  });

  test('is satisfied once setup has run', async () => {
    expect(frontendFacts(await checks())).toEqual({
      'frontend-route': true,
      'frontend-access': true,
      'frontend-port': true,
      'frontend-gateway': true,
      'frontend-profile': true,
    });
  });

  test('each missing piece is its own fact, with the command that fixes it', async () => {
    fake.ipRoutes = [];
    const app = fake.apps.find((a) => a['name'] === 'agentlab-test') ?? {};
    app['destinations'] = objs(app['destinations']).filter((d) => !d['cidr']);
    fake.gateway = fake.gateway.map((r) => ({ ...r, traffic: RULE_OFF }));
    fake.profile = { default: true, include: [{ host: 'intranet.example.com' }] };
    const all = await checks();
    expect(frontendFacts(all)).toEqual({
      'frontend-route': false,
      'frontend-access': false,
      'frontend-port': true,
      'frontend-gateway': false,
      'frontend-profile': false,
    });
    for (const id of ['frontend-route', 'frontend-access', 'frontend-gateway', 'frontend-profile']) {
      expect(all[id]?.[3]).toContain('agentctl cloudflare setup');
    }
    expect(all['frontend-route']?.[2]).toContain(`${EDGE} and ${HUB} not routed`);
  });

  test('one address missing is named, and the other is not blamed', async () => {
    fake.ipRoutes = fake.ipRoutes.filter((r) => r['network'] === EDGE);
    const app = fake.apps.find((a) => a['name'] === 'agentlab-test') ?? {};
    app['destinations'] = objs(app['destinations']).filter((d) => d['cidr'] !== HUB);
    const all = await checks();
    expect(all['frontend-route']?.[2]).toContain(`${HUB} not routed`);
    expect(all['frontend-route']?.[2]).not.toContain(EDGE);
    expect(all['frontend-access']?.[2]).toContain(`does not cover ${HUB} on port 80`);
  });

  test('a destination for either address on another port is its own error', async () => {
    const app = fake.apps.find((a) => a['name'] === 'agentlab-test') ?? {};
    app['destinations'] = [...objs(app['destinations']), { type: 'private', cidr: HUB, port_range: '8444' }];
    const all = await checks();
    expect(all['frontend-port']?.[1]).toBe(false);
    expect(all['frontend-port']?.[4]).toBe('error');
    expect(all['frontend-port']?.[3]).toContain('agentctl cloudflare setup');
  });

  test('an Exclude-mode profile that keeps an address out of the client is an error, and never edited', async () => {
    fake.profiles = [{ policy_id: 'ops', name: 'Ops', exclude: [{ address: '10.0.0.0/8' }] }];
    const all = await checks();
    expect(all['frontend-excluded']?.[1]).toBe(false);
    expect(all['frontend-excluded']?.[2]).toContain("the 'Ops' device profile excludes 10.0.0.0/8");
    expect(all['frontend-excluded']?.[4]).toBe('error');
    expect(all['frontend-excluded']?.[3]).toContain('never edits an Exclude list');
    await runSetup();
    expect(fake.profiles[0]?.['exclude']).toEqual([{ address: '10.0.0.0/8' }]);
    expect(fake.profiles[0]).not.toHaveProperty('include');
  });

  test('an Exclude entry that covers only the hub’s address is just as much an error', async () => {
    fake.profiles = [{ policy_id: 'ops', name: 'Ops', exclude: [{ address: '10.207.253.0/24' }] }];
    expect((await checks())['frontend-excluded']?.[2]).toContain('excludes 10.207.253.0/24');
  });

  test('an Exclude entry that covers neither address is fine', async () => {
    fake.profiles = [{ policy_id: 'ops', name: 'Ops', exclude: [{ address: '192.168.0.0/16' }] }];
    expect(await checks()).not.toHaveProperty('frontend-excluded');
  });
});
