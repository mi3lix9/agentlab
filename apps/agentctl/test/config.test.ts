// Ported from cli/tests/test_cli.py: Config, and Migration's cases about what cluster.toml resolves to.
import { afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PRIVATE, previousSubnets, publicCluster } from '@agentlab/cluster';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as agents from '../src/agents.ts';
import * as config from '../src/config.ts';
import * as disks from '../src/disks.ts';
import * as install from '../src/install.ts';
import * as render from '../src/render.ts';
import * as tomledit from '../src/tomledit.ts';
import * as wslhost from '../src/wslhost.ts';
import { at, BASE, EXAMPLE, ONE, PUBLIC, problems, quiet, REPO, resolve } from './helpers.ts';

beforeAll(() => {
  spyOn(wslhost, 'isWsl').mockReturnValue(false);
  quiet();
});

afterEach(() => {
  quiet();
});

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
    const ram = spyOn(config.host, 'ramBytes').mockReturnValue(32 * 2 ** 30);
    try {
      const cfg = resolve(sara, {
        limits__total_memory: 'auto',
        limits__host_reserve: '4g',
        defaults__memory: 'auto',
      });
      expect(cfg.limits.total_memory).toBe('28672m');
      expect(Object.fromEntries(cfg.agents.map((a) => [a.id, a.memory]))).toEqual({ sara: '8g', omar: '28672m' });
      // the default keeps 15% of RAM, at least 8 GiB: 8 GiB of 32
      expect(resolve(BASE, { limits__total_memory: 'auto' }).limits.total_memory).toBe('24576m');
      expect(resolve(BASE, { limits__total_memory: 'auto' }).limits.host_reserve).toBe('auto');
      expect(resolve(BASE, { limits__total_memory: 'auto', limits__host_reserve: 'Auto' }).limits.total_memory).toBe(
        '24576m',
      );
      expect(resolve(BASE, { limits__total_memory: 'auto', limits__host_reserve: '15%' }).limits.total_memory).toBe(
        '27852m',
      );
      ram.mockReturnValue(128 * 2 ** 30); // past 8 GiB 15% keeps more: 19.2 GiB of 128
      expect(resolve(BASE, { limits__total_memory: 'auto' }).limits.total_memory).toBe('111411m');
      expect(problems(BASE, { limits__total_memory: 'auto', limits__host_reserve: '200g' })).toContain('under 1 GiB');
    } finally {
      ram.mockRestore();
    }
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
    const found = spyOn(config.host, 'tailnetShort').mockImplementation((domain) => {
      looked.push(domain);
      return 'box';
    });
    try {
      expect([resolve(tailnet).short_host, resolve(tailnet).short_host_set]).toEqual(['box', false]);
      expect(looked[0]).toBe('box.tail1234.ts.net');
      const set = resolve(tailnet, { cluster__short_host: 'Jelly' });
      expect([set.short_host, set.short_host_set]).toEqual(['jelly', true]);
      expect(json(set)['short_host']).toBe('jelly');
    } finally {
      found.mockRestore();
    }
    expect(problems(tailnet, { cluster__short_host: 'box.tail1234' })).toContain('one name with no dots');
    expect(config.tailnetShort('agents.example.com')).toBe(''); // not a MagicDNS name: nothing is looked up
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

  test('[auto_reply]: defaults, a valid section, and each refusal', () => {
    expect(resolve().auto_reply).toEqual({
      apps: [],
      provider: 'typesafe',
      model: 'jev-latest',
      threshold: 0.6,
      key_file: '/srv/agentlab/secrets/auto-reply.key',
      base_url: '',
    });
    const models = {
      typesafe: 'jev-latest',
      openrouter: '~typesafe/jev-latest',
      openai: 'gpt-6-luna',
      gemini: 'gemini-decision-1',
      ollaya: 'laya:latest',
    };
    for (const [provider, model] of Object.entries(models)) {
      expect(resolve(BASE, { auto_reply__provider: provider }).auto_reply.model).toBe(model);
    }
    const ok = resolve(BASE, {
      auto_reply__apps: ['slack', 'telegram', 'discord'],
      auto_reply__provider: 'openai',
      auto_reply__model: 'm/x',
      auto_reply__threshold: 0,
      auto_reply__key_file: '/k',
      auto_reply__base_url: ' http://h:1 ',
    });
    expect(ok.auto_reply).toEqual({
      apps: ['slack', 'telegram', 'discord'],
      provider: 'openai',
      model: 'm/x',
      threshold: 0,
      key_file: '/k',
      base_url: 'http://h:1',
    });
    expect(problems(BASE, { auto_reply__apps: ['whatsapp'] })).toContain('"whatsapp" has no auto-reply');
    expect(problems(BASE, { auto_reply__apps: ['irc'] })).toContain("'irc' is not one of");
    expect(problems(BASE, { auto_reply__apps: ['slack', 'slack'] })).toContain('twice');
    expect(problems(BASE, { auto_reply__apps: 'slack' })).toContain('apps must be a list');
    expect(problems(BASE, { auto_reply__provider: 'native' })).toContain('provider must be one of "typesafe"');
    expect(problems(BASE, { auto_reply__model: 3 })).toContain('model must be a string');
    expect(problems(BASE, { auto_reply__base_url: 3 })).toContain('base_url must be a string');
    expect(problems(BASE, { auto_reply__threshold: 1.5 })).toContain('threshold must be a number from 0 to 1');
    expect(problems(BASE, { auto_reply__threshold: -0.1 })).toContain('threshold must be a number from 0 to 1');
    expect(problems(BASE, { auto_reply__threshold: '0.5' })).toContain('threshold must be a number from 0 to 1');
    expect(problems(BASE, { auto_reply__colour: 'x' })).toContain("[auto_reply] unknown key 'colour'");
    expect(problems(BASE, { jev__provider: 'native' })).toContain('[jev] was renamed [auto_reply]');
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

  test('per-person storage', () => {
    const text = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"');
    const cfg = resolve(text, { storage__mode: 'per-person', storage__person_sizes: { 'sara@example.com': '120G' } });
    expect(cfg.agents[1]?.path).toBe('/srv/agentlab/people/sara-example-com/omar');
    expect(disks.units(cfg).map((u) => [u.image, u.mount, u.size])).toEqual([
      ['/srv/agentlab/disks/sara-example-com.img', '/srv/agentlab/people/sara-example-com', '120g'],
    ]);
  });

  test("the shared pool's image can be elsewhere", () => {
    const cfg = resolve(BASE, { storage__pool_size: '100G', storage__pool_image: '/opt/lab/agents-pool.img' });
    expect(disks.units(cfg)[0]?.image).toBe('/opt/lab/agents-pool.img');
    expect(disks.units(cfg)[0]?.mount).toBe('/srv/agentlab/agents');
    expect(disks.units(resolve())).toEqual([]);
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
  test('a published hub names its one owner', () => {
    const cfg = resolve(ONE, { hub__publish: 7190, cluster__publish_address: '0.0.0.0' });
    const hub = render.core(cfg).services['hub'];
    expect(at(hub, 'ports')).toEqual(['0.0.0.0:7190:8080']);
    expect(at(hub, 'environment', 'HUB_PUBLISHED_OWNER')).toBe('sara@example.com');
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

  test('extra stacks', () => {
    const cfg = resolve(BASE, { hub__extra_stacks: ['media-arr', 'media_jellyfin'] });
    expect(at(json(cfg), 'hub', 'extra_stacks')).toEqual(['media-arr', 'media_jellyfin']);
    expect(problems(BASE, { hub__extra_stacks: ['../etc'] })).toContain('extra_stacks');
  });

  test('a new agent is published like the others', () => {
    const text = ONE + '\n[agents.publish]\nt3 = 7111\naccounts = 7112\nfiles = 7115\n\n[hub]\npublish = 7190\n';
    const cfg = config.loads(text);
    expect(agents.nextPorts(cfg)).toEqual({ t3: 7121, accounts: 7122, files: 7125 });
    const added = tomledit.addAgent(text, 'lina', 'sara@example.com', {}, agents.nextPorts(cfg));
    expect(config.loads(added).agents.at(-1)?.publish).toEqual({ t3: 7121, accounts: 7122, files: 7125 });
    expect(agents.nextPorts(resolve(ONE))).toEqual({});
  });
});
