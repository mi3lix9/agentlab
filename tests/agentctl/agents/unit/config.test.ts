// Ported from cli/tests/test_cli.py: Config, and Migration's cases about what cluster.toml resolves to.
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { PRIVATE, previousSubnets, publicCluster } from '@agentlab/platform/cluster';
import { Effect } from 'effect';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { nextPorts } from '#agentctl/src/features/agents/index.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { deploy, StacksPinsService, StacksRenderService } from '#agentctl/src/features/stacks/index.ts';
import { type Unit, unitsOf } from '#agentctl/src/features/storage/utils/disks.ts';
import * as install from '#agentctl/src/features/setup/utils/install.ts';
import * as tomledit from '#agentctl/src/core/utils/tomledit.ts';
import {
  at,
  BASE,
  configOn,
  EXAMPLE,
  ONE,
  problems,
  PUBLIC,
  quiet,
  REPO,
  resolve,
} from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

const util = utilWith();
const rendering = StacksRenderService.make(util, StacksPinsService.make(util));

// the stacks' documents, as the render service makes them
const render = {
  agent: (cfg: config.Cluster, a: config.AgentCfg) => Effect.runSync(rendering.agent(cfg, a)),
  core: (cfg: config.Cluster) => Effect.runSync(rendering.core(cfg)),
  docket: (cfg: config.Cluster) => Effect.runSync(rendering.docket(cfg)),
};

beforeAll(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

// the disks the config keeps, on a host whose own disk size does not matter here
const units = (cfg: config.Cluster): Unit[] => unitsOf(cfg, 0);

function example(): config.Cluster {
  return config.resolve(Bun.TOML.parse(readFileSync(EXAMPLE, 'utf8')) as Record<string, unknown>);
}

function json(cfg: config.Cluster): Record<string, unknown> {
  return JSON.parse(config.toJson(cfg)) as Record<string, unknown>;
}

describe('Config', () => {
  test('the example resolves', () => {
    const cfg = example();
    expect(cfg.agents.map((a) => a.id)).toEqual(['admin', 'sara', 'sara-mobile']);
    expect(cfg.auth.ingress).toBe('cloudflared');
  });

  test('the example renders to the cluster.json the other parts test with', () => {
    // cluster.example.json is what the gate, the hub and the host load in their tests (Python wrote 12.0 for 12)
    const golden: unknown = JSON.parse(readFileSync(join(REPO, 'cluster.example.json'), 'utf8'));
    expect(JSON.parse(config.toJson(example()))).toEqual(golden);
  });

  test('auto memory is the RAM left after the reserve, and agents may use all of it', () => {
    const sara = BASE.replace('owner = "sara@example.com"', 'owner = "sara@example.com"\nmemory = "8g"');
    const on32 = configOn({ ramBytes: () => 32 * 2 ** 30 });
    const cfg = on32.resolve(sara, {
      limits__total_memory: 'auto',
      limits__host_reserve: '4g',
      defaults__memory: 'auto',
    });
    expect(cfg.limits.total_memory).toBe('28672m');
    expect(Object.fromEntries(cfg.agents.map((a) => [a.id, a.memory]))).toEqual({ sara: '8g', omar: '28672m' });
    // the default keeps 15% of RAM, at least 8 GiB: 8 GiB of 32
    expect(on32.resolve(BASE, { limits__total_memory: 'auto' }).limits.total_memory).toBe('24576m');
    expect(on32.resolve(BASE, { limits__total_memory: 'auto' }).limits.host_reserve).toBe('auto');
    expect(on32.resolve(BASE, { limits__total_memory: 'auto', limits__host_reserve: 'Auto' }).limits.total_memory).toBe(
      '24576m',
    );
    expect(on32.resolve(BASE, { limits__total_memory: 'auto', limits__host_reserve: '15%' }).limits.total_memory).toBe(
      '27852m',
    );
    // past 8 GiB 15% keeps more: 19.2 GiB of 128
    const on128 = configOn({ ramBytes: () => 128 * 2 ** 30 });
    expect(on128.resolve(BASE, { limits__total_memory: 'auto' }).limits.total_memory).toBe('111411m');
    expect(on128.problems(BASE, { limits__total_memory: 'auto', limits__host_reserve: '200g' })).toContain(
      'under 1 GiB',
    );
    expect(config.reserved('auto', 32 * 2 ** 30)).toBe(8 * 2 ** 30);
    expect(config.reserved('auto', 64 * 2 ** 30)).toBe(Math.floor((64 * 2 ** 30 * 15) / 100));
    expect(problems(BASE, { limits__host_reserve: '120%' })).toContain('0% to 99%');
    expect(problems(BASE, { limits__host_reserve: 'lots' })).toContain('[limits] host_reserve');
  });

  test('machine names and IPs only where people reach it inside their network', () => {
    const tailnet = BASE.replace('mode = "cloudflare-access"', 'mode = "tailscale"')
      .replace('domain = "agents.example.com"', 'domain = "my-server"')
      .replace('hub_domain = "agents-hub.example.com"\n', '');
    expect(problems(tailnet)).toBe('');
    expect(problems(tailnet.replace('"my-server"', '"100.64.0.7"'))).toBe('');
    expect(problems(BASE.replace('domain = "agents.example.com"', 'domain = "my-server"'))).toContain(
      'is not a hostname',
    );
    expect(problems(tailnet.replace('"my-server"', '"my_server"'))).toContain('is not a hostname');
  });

  test('the short tailnet name: set, or found for a MagicDNS domain this machine resolves', () => {
    const tailnet = BASE.replace('mode = "cloudflare-access"', 'mode = "tailscale"')
      .replace('domain = "agents.example.com"', 'domain = "box.tail1234.ts.net"')
      .replace('hub_domain = "agents-hub.example.com"\n', '');
    const looked: string[] = [];
    const found = configOn({
      tailnetShort: (domain) => {
        looked.push(domain);
        return 'box';
      },
    });
    expect([found.resolve(tailnet).short_host, found.resolve(tailnet).short_host_set]).toEqual(['box', false]);
    expect(looked[0]).toBe('box.tail1234.ts.net');
    const set = found.resolve(tailnet, { cluster__short_host: 'Jelly' });
    expect([set.short_host, set.short_host_set]).toEqual(['jelly', true]);
    expect(json(set)['short_host']).toBe('jelly');
    expect(problems(tailnet, { cluster__short_host: 'box.tail1234' })).toContain('one name with no dots');
    expect(config.liveHost(util).tailnetShort('agents.example.com')).toBe(''); // not a MagicDNS name: nothing is looked up
  });

  test("the access guide's examples resolve", () => {
    const guide = readFileSync(join(REPO, 'skills', 'agentlab', 'references', 'access.md'), 'utf8');
    const justYou = guide.slice(guide.indexOf('### Just you'));
    const block = justYou.split('```toml\n')[1]?.split('```')[0] ?? '';
    const cfg = config.resolve(
      Bun.TOML.parse(block.replace('[cluster]\n', '[cluster]\nname = "home"\n')) as Record<string, unknown>,
    );
    expect(cfg.agents.map((a) => a.publish['t3'])).toEqual([7101, 7111]);
  });

  test('the public JSON has the contract shape and no private keys', () => {
    const out = json(resolve());
    for (const key of [
      'name',
      'domain',
      'hub_domain',
      'coolify_domain',
      'pair_domain',
      'agents',
      'auth',
      'storage',
      'limits',
      'android',
      'ios',
      'backups',
      'companions',
      'data',
      'deploy',
      'isolation',
      'timezone',
    ]) {
      expect(out).toHaveProperty(key);
    }
    for (const key of PRIVATE) expect(out).not.toHaveProperty(key);
    expect(Object.keys(at(out, 'auth') as object).sort()).toEqual(
      ['mode', 'ingress', 'admins', 'allow_domains', 'cloudflare', 'tinyauth', 'hub_port'].sort(),
    );
    expect(at(out, 'agents', 0, 'upstream')).toBe('http://agent-sara');
    expect(at(out, 'agents', 0, 'path')).toBe('/srv/agentlab/agents/sara');
    expect(at(out, 'agents', 0, 'subnet')).toBe('10.207.1.0/24');
  });

  test('every problem is listed at once', () => {
    const text = BASE.replace('mode = "cloudflare-access"', 'mode = "magic"').replace('id = "omar"', 'id = "Omar"');
    const found = problems(text, { cluster__colour: 'blue' });
    expect(found).toContain('mode must be one of');
    expect(found).toContain("id 'Omar'");
    expect(found).toContain("unknown key 'colour'");
  });

  test('required and reserved', () => {
    expect(problems(BASE.replace('domain = "agents.example.com"\n', ''))).toContain('domain is required');
    expect(problems(BASE.replace('id = "omar"', 'id = "hub"'))).toContain("id 'hub'");
    expect(problems(BASE.replace('team = "example"', 'team = ""'))).toBe('');
    expect(problems(BASE.replace('team = "example"', 'team = "Not A Team"'))).toContain('team must be');
  });

  test('the ingress must suit the mode', () => {
    expect(problems(BASE, { auth__ingress: 'public' })).toContain('does not work with mode');
    const tiny = `${BASE.replace('mode = "cloudflare-access"', 'mode = "tinyauth"')}
[auth.tinyauth]
domain = "login.example.com"
google_client_id_file = "/s/id"
google_client_secret_file = "/s/secret"
`;
    expect(resolve(tiny, { auth__ingress: 'cloudflared' }).auth.ingress).toBe('cloudflared');
  });

  test('allow_domains', () => {
    expect(resolve(BASE, { auth__allow_domains: ['Example.com'] }).auth.allow_domains).toEqual(['example.com']);
    expect(problems(BASE, { auth__allow_domains: ['not a domain'] })).toContain('allow_domains must be a list');
    expect(
      problems(BASE.replace('mode = "cloudflare-access"', 'mode = "tailscale"'), { auth__allow_domains: ['x.io'] }),
    ).toContain('allow_domains works with');
  });

  test('owners may own several agents', () => {
    const cfg = resolve(BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"'));
    expect(new Set(cfg.agents.map((a) => a.owner))).toEqual(new Set(['sara@example.com']));
  });

  test('subnets stay put', () => {
    const cfg = resolve(BASE, {}, { omar: 7 });
    expect(Object.fromEntries(cfg.agents.map((a) => [a.id, a.subnet]))).toEqual({
      sara: '10.207.1.0/24',
      omar: '10.207.7.0/24',
    });
    const again = resolve(BASE, {}, previousSubnets(publicCluster(cfg)));
    expect(again.agents.map((a) => a.subnet)).toEqual(cfg.agents.map((a) => a.subnet));
  });

  test('pair_domain needs the id', () => {
    expect(problems(PUBLIC, { cluster__pair_domain: 't3.example.com' })).toContain('pair_domain');
    const cfg = resolve(PUBLIC, { cluster__pair_domain: '{id}-t3.example.com' });
    expect(cfg.agents[0]?.pair_host).toBe('sara-t3.example.com');
  });

  test('webhooks and the gate for the published port are off until the cluster says', () => {
    const off = resolve(PUBLIC, {});
    expect([off.hooks_domain, off.publish_via_gate]).toEqual(['', false]);
    const on = resolve(PUBLIC, { cluster__hooks_domain: 'Agents-Hooks.example.com', cluster__publish_via_gate: true });
    expect([on.hooks_domain, on.publish_via_gate]).toEqual(['agents-hooks.example.com', true]);
    expect(problems(PUBLIC, { cluster__hooks_domain: 'not a host' })).toContain('hooks_domain');
    expect(problems(PUBLIC, { cluster__hooks_domain: 'agents.example.com' })).toContain('hooks_domain');
  });

  test('per-person storage', () => {
    const text = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"');
    const cfg = resolve(text, { storage__mode: 'per-person', storage__person_sizes: { 'sara@example.com': '120G' } });
    expect(cfg.agents[1]?.path).toBe('/srv/agentlab/people/sara-example-com/omar');
    expect(units(cfg).map((u) => [u.image, u.mount, u.size])).toEqual([
      ['/srv/agentlab/disks/sara-example-com.img', '/srv/agentlab/people/sara-example-com', '120g'],
    ]);
  });

  test("the shared pool's image can be elsewhere", () => {
    const cfg = resolve(BASE, { storage__pool_size: '100G', storage__pool_image: '/opt/lab/agents-pool.img' });
    expect(units(cfg)[0]?.image).toBe('/opt/lab/agents-pool.img');
    expect(units(cfg)[0]?.mount).toBe('/srv/agentlab/agents');
    expect(units(resolve())).toEqual([]);
  });

  test('the shared pool is the whole budget, whatever else lives outside it or pool_size says', () => {
    const at = (budget: string, pool = '100G') =>
      units(resolve(BASE, { storage__pool_size: pool, storage__budget: budget }))[0]?.size;
    expect(at('100G')).toBe('100g');
    expect(at('100G', '50G')).toBe('100g');
    expect(at('250G')).toBe('250g');
    // 107374182400 bytes, the live pool's image exactly: an apply leaves it as it is
    expect(units(resolve(BASE, { storage__pool_size: '100G' }))[0]?.size).toBe('100g');
  });

  test('an unset or auto budget is the pool size, never a smaller default', () => {
    const budget = (over: Record<string, string>) => resolve(BASE, over).storage.budget;
    expect(budget({ storage__pool_size: '512G' })).toBe('512g');
    expect(budget({ storage__pool_size: '512G', storage__budget: 'auto' })).toBe('512g');
    expect(units(resolve(BASE, { storage__pool_size: '512G' }))[0]?.size).toBe('512g');
    expect(budget({})).toBe('100g');
    expect(budget({ storage__pool_size: '512G', storage__budget: '600G' })).toBe('600g');
  });

  test('published ports only for one person without a gate', () => {
    const one = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"');
    const text = `${one}\n[agents.publish]\nt3 = 7101\n`;
    expect(problems(text)).toContain('bypass the gate');
    const local = text.replace('mode = "cloudflare-access"', 'mode = "none"');
    expect(resolve(local).agents[1]?.publish).toEqual({ t3: 7101 });
    const two = `${BASE}\n[agents.publish]\nt3 = 7101\n`.replace('mode = "cloudflare-access"', 'mode = "none"');
    expect(problems(two)).toContain('bypass the gate');
    expect(problems(local.replace('t3 = 7101', 'ssh = 22'))).toContain('unknown tool');
  });

  test('hostname and image overrides', () => {
    const cfg = resolve(BASE.replace('id = "omar"', 'id = "omar"\nhostname = "box"\nimage = "mine/agent:1"'));
    const omar = cfg.agents[1];
    if (!omar) throw new Error('no omar');
    const body = at(render.agent(cfg, omar), 'services', 'agent');
    expect([at(body, 'hostname'), at(body, 'image')]).toEqual(['box', 'mine/agent:1']);
    expect(body).not.toHaveProperty('pull_policy');
  });

  test('color is optional and checked', () => {
    const cfg = resolve(BASE.replace('id = "omar"', 'id = "omar"\ncolor = "green"'));
    expect(cfg.agents.map((a) => a.color)).toEqual(['', 'green']);
    expect(at(json(cfg), 'agents', 1, 'color')).toBe('green');
    expect(problems(BASE.replace('id = "omar"', 'id = "omar"\ncolor = "mauve"'))).toContain(
      'must be one of green, pink',
    );
  });
});

describe('Migration (config)', () => {
  test('a published hub names its one owner, only on a listener of its own network', () => {
    const cfg = resolve(ONE, { hub__publish: 7190, cluster__publish_address: '0.0.0.0' });
    const core = render.core(cfg);
    const hub = core.services['hub'];
    // the published port reaches :8082 on the hub's own network; :8080 (the edge's, companions') never trusts it
    expect(at(hub, 'ports')).toEqual(['0.0.0.0:7190:8082']);
    expect(at(hub, 'environment', 'HUB_PUBLISHED_OWNER')).toBe('sara@example.com');
    expect(at(hub, 'environment', 'HUB_PUBLISHED_ADDRESS')).toBe('10.207.254.2');
    expect(at(hub, 'environment', 'HUB_PUBLISHED_PORT')).toBe('8082');
    expect(at(hub, 'networks', 'agentlab-hub-published')).toEqual({ ipv4_address: '10.207.254.2', gw_priority: 1 });
    expect(at(core, 'networks', 'agentlab-hub-published')).toEqual({ external: true, name: 'agentlab-hub-published' });
    expect(deploy.networks(cfg)).toContainEqual(['agentlab-hub-published', 'al-hub-pub', '10.207.254.0/24']);
    expect(deploy.networks(resolve(ONE)).some(([n]) => n === 'agentlab-hub-published')).toBe(false);
    expect(at(render.core(resolve(ONE)).services['hub'], 'environment', 'HUB_PUBLISHED_OWNER')).toBeUndefined();
    // Docket likewise: its person only on its fixed address on its own network, which agents' networks never reach
    const docket = at(render.docket(cfg), 'services', 'docket');
    expect(at(docket, 'environment', 'DOCKET_PUBLISHED_OWNER')).toBe('sara@example.com');
    expect(at(docket, 'environment', 'DOCKET_PUBLISHED_ADDRESS')).toBe('10.207.255.3');
    expect(at(docket, 'networks', 'agentlab-docket')).toEqual({ aliases: ['docket'], ipv4_address: '10.207.255.3' });
    expect(at(hub, 'environment', 'HUB_DOCKET_PUBLISHED_URL')).toBe('http://10.207.255.3:8082');
    const unpublished = at(render.docket(resolve(ONE)), 'services', 'docket');
    expect(at(unpublished, 'environment', 'DOCKET_PUBLISHED_OWNER')).toBeUndefined();
    expect(at(unpublished, 'networks', 'agentlab-docket')).toEqual({ aliases: ['docket'] });
    expect(at(json(cfg), 'hub', 'publish')).toBe(7190);
    expect(problems(BASE, { hub__publish: 7190 })).toContain('bypass the gate');
  });

  test('published ports leave tailscale alone', () => {
    const cfg = resolve(ONE, { hub__publish: 7190 });
    expect(config.portsOnly(cfg)).toBe(false);
    cfg.agents.forEach((a, i) => {
      a.publish = { t3: 7101 + 10 * i };
    });
    expect(config.portsOnly(cfg)).toBe(true);
    expect(install.stepEnv(cfg, '/etc/agentlab/cluster.toml')['AGENTLAB_SERVE']).toBe('');
    const first = cfg.agents[0];
    if (!first) throw new Error('no agent');
    const env = at(render.agent(cfg, first), 'services', 'agent', 'environment');
    expect(at(env, 'AGENTLAB_PUBLISHED')).toBe('t3=7101');
    expect(at(env, 'AGENTLAB_PUBLISHED_HUB')).toBe('7190');
  });

  test('extra secrets mount into the hub', () => {
    expect(at(render.core(resolve(ONE)).services['hub'], 'environment')).not.toHaveProperty('HUB_EXTRA_SECRETS');
    const cfg = resolve(ONE, {
      hub__extra_secrets: '/srv/other/secrets/',
      hub__extra_secrets_map: '/srv/other/map.json',
      hub__extra_secrets_label: 'Homelab',
    });
    const hub = render.core(cfg).services['hub'];
    expect(at(hub, 'volumes')).toContain('/srv/other/secrets:/extra-secrets');
    expect(at(hub, 'volumes')).toContain('/srv/other/map.json:/extra-secrets-map.json:ro');
    expect(at(hub, 'environment', 'HUB_EXTRA_SECRETS_LABEL')).toBe('Homelab');
    expect(at(json(cfg), 'hub', 'extra_secrets')).toEqual({
      folder: '/srv/other/secrets',
      map: '/srv/other/map.json',
      label: 'Homelab',
    });
    expect(problems(BASE, { hub__extra_secrets: 'secrets' })).toContain('must be an absolute path');
    expect(problems(BASE, { hub__extra_secrets_map: '/srv/map.json' })).toContain('needs extra_secrets');
  });

  test('nightly backups can be off', () => {
    expect(resolve().backups.enabled).toBe(true);
    const cfg = resolve(BASE, { backups__enabled: false });
    expect(at(json(cfg), 'backups', 'enabled')).toBe(false);
    expect(problems(BASE, { backups__enabled: 'no' })).toContain('[backups] enabled must be true or false');
  });

  test('the iOS simulator is off with a default runtime, and its section is checked', () => {
    expect(resolve().ios).toEqual({ enabled: false, runtime: 'ios-27.2-24B8117-arm64' });
    const cfg = resolve(BASE, { ios__enabled: true, ios__runtime: 'ios-26.0-23A344-arm64' });
    expect(cfg.ios).toEqual({ enabled: true, runtime: 'ios-26.0-23A344-arm64' });
    expect(problems(BASE, { ios__enabled: 'yes' })).toContain('[ios] enabled must be true or false');
    expect(problems(BASE, { ios__runtime: 7 })).toContain('[ios] runtime must be a runtime folder name');
    expect(problems(BASE, { ios__runtime: '../x' })).toContain('[ios] runtime must be a runtime folder name');
    expect(problems(BASE, { ios__nope: 1 })).toContain("[ios] unknown key 'nope'");
  });

  test('the install steps are told whether iOS is on and which runtime', () => {
    const vars = (c: config.Cluster) => install.stepEnv(c, '/etc/agentlab/cluster.toml');
    expect(vars(resolve())).toMatchObject({ AGENTLAB_IOS: '', AGENTLAB_IOS_RUNTIME: 'ios-27.2-24B8117-arm64' });
    expect(vars(resolve(BASE, { ios__enabled: true }))['AGENTLAB_IOS']).toBe('1');
  });

  test('extra stacks', () => {
    const cfg = resolve(BASE, { hub__extra_stacks: ['media-arr', 'media_jellyfin'] });
    expect(at(json(cfg), 'hub', 'extra_stacks')).toEqual(['media-arr', 'media_jellyfin']);
    expect(problems(BASE, { hub__extra_stacks: ['../etc'] })).toContain('extra_stacks');
  });

  test('a new agent is published like the others', () => {
    const text = ONE + '\n[agents.publish]\nt3 = 7111\naccounts = 7112\nfiles = 7115\n\n[hub]\npublish = 7190\n';
    const cfg = config.loads(text);
    expect(nextPorts(cfg)).toEqual({ t3: 7121, accounts: 7122, files: 7125 });
    const added = tomledit.addAgent(text, 'lina', 'sara@example.com', {}, nextPorts(cfg));
    expect(config.loads(added).agents.at(-1)?.publish).toEqual({ t3: 7121, accounts: 7122, files: 7125 });
    expect(nextPorts(resolve(ONE))).toEqual({});
  });
});
