// Ported from cli/tests/test_cli.py: Rendering, Yaml, TomlEdits, and Migration's rendering cases (bark, hub mounts).
import { afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { fromState, migrateToml } from '@agentlab/cluster';
import { readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import * as apply from '../src/apply.ts';
import * as cloudflare from '../src/cloudflare.ts';
import * as config from '../src/config.ts';
import * as coolify from '../src/coolify.ts';
import * as pins from '../src/pins.ts';
import * as render from '../src/render.ts';
import * as tomledit from '../src/tomledit.ts';
import * as deploy from '../src/deploy.ts';
import * as util from '../src/util.ts';
import { OUT, Plan } from '../src/util.ts';
import * as wslhost from '../src/wslhost.ts';
import * as yaml from '../src/yaml.ts';
import { at, BASE, EXAMPLE, HTTPS, ONE, PUBLIC, problems, quiet, resolve, tempDir } from './helpers.ts';

beforeAll(() => {
  spyOn(wslhost, 'isWsl').mockReturnValue(false);
  quiet();
});

afterEach(() => {
  quiet();
});

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null ? (v as Rec) : {});
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

function agentDoc(cfg: config.Cluster, i: number): Rec {
  const a = cfg.agents[i];
  if (!a) throw new Error(`no agent ${i}`);
  return render.agent(cfg, a);
}

function companionDoc(cfg: config.Cluster, i: number): Rec {
  const c = cfg.companions[i];
  if (!c) throw new Error(`no companion ${i}`);
  return render.companion(cfg, c);
}

describe('Rendering', () => {
  const cfg = resolve(PUBLIC, {
    cluster__pair_domain: '{id}-t3.example.com',
    cluster__coolify_domain: 'agents-coolify.example.com',
  });
  const edge = render.edge(cfg);
  const routers = rec(at(edge, 'http', 'routers'));
  const middlewares = rec(at(edge, 'http', 'middlewares'));

  test('pass one strips, then checks, then hands to pass two', () => {
    const ingress = Object.entries(routers).filter(([, r]) => JSON.stringify(at(r, 'entryPoints')) !== '["routed"]');
    expect(ingress.length).toBeGreaterThan(0);
    for (const [name, r] of ingress) {
      const mws = strings(at(r, 'middlewares'));
      const first = rec(at(middlewares, mws[0] ?? '', 'headers', 'customRequestHeaders'));
      for (const header of render.CLIENT_HEADERS) if (header !== 'X-Agentlab-Site') expect(first[header]).toBe('');
      if (name.startsWith('pair-')) {
        expect(String(at(r, 'service')).endsWith('-t3')).toBe(true);
        expect(mws.length).toBe(1);
        continue;
      }
      expect(at(r, 'service')).toBe('pass2');
      expect(mws.at(-1)).toBe('gate');
      expect(['agent', 'hub', 'coolify']).toContain(String(first['X-Agentlab-Site']));
    }
  });

  test("the gate's answer is passed on", () => {
    expect(at(middlewares, 'gate', 'forwardAuth', 'authResponseHeaders')).toEqual(render.IDENTITY);
    expect(at(middlewares, 'gate', 'forwardAuth', 'address')).toBe('http://gate:8080/verify');
  });

  test('pass two is only reachable inside the edge', () => {
    expect(at(render.edgeService(cfg), 'command')).toContain('--entrypoints.routed.address=127.0.0.1:8089');
    for (const [name, r] of Object.entries(routers)) {
      if (at(r, 'service') !== 'pass2' && !name.startsWith('pair-')) expect(at(r, 'entryPoints')).toEqual(['routed']);
    }
    for (const r of Object.values(routers)) {
      if (JSON.stringify(at(r, 'entryPoints')) === '["routed"]') {
        expect(String(at(r, 'rule'))).toContain('Header(`X-Agentlab-Site`');
      }
    }
  });

  test('agent routes follow the gate', () => {
    expect(String(at(routers, 'sara-t3', 'rule'))).toContain('Header(`X-Agentlab-Agent`, `sara`)');
    expect(Number(at(routers, 'sara-accounts', 'priority'))).toBeGreaterThan(Number(at(routers, 'menu', 'priority')));
    expect(Number(at(routers, 'menu', 'priority'))).toBeGreaterThan(Number(at(routers, 'sara-t3', 'priority')));
    expect(at(routers, 'sara-accounts', 'middlewares')).toEqual(['strip-accounts']);
    expect(rec(routers['sara-terminal'])).not.toHaveProperty('middlewares');
  });

  test('the edge listens on loopback only', () => {
    expect(at(render.edgeService(cfg), 'ports')).toEqual(['127.0.0.1:8088:8088']);
  });

  test("the edge's health check pings it on loopback with the flags it runs with", () => {
    const edge = render.edgeService(cfg);
    const check = strings(at(edge, 'healthcheck', 'test'));
    expect(check.slice(0, 3)).toEqual(['CMD', 'traefik', 'healthcheck']);
    expect(check).toContain('--entrypoints.ping.address=127.0.0.1:8082');
    for (const flag of check.slice(3)) expect(at(edge, 'command')).toContain(flag);
    expect(rec(render.core(cfg).services['edge'])).toHaveProperty('healthcheck');
  });

  test('agents publish nothing and have a fixed address', () => {
    const body = agentDoc(cfg, 0);
    const svc = rec(at(body, 'services', 'agent'));
    expect(svc).not.toHaveProperty('ports');
    expect(at(svc, 'networks', 'agentlab-sara', 'ipv4_address')).toBe('10.207.1.2');
    expect(at(svc, 'networks', 'agentlab-sara', 'interface_name')).toBe('veth-agentlab'); // not advertised by T3
    expect(svc['runtime']).toBe('sysbox-runc');
    expect(svc).not.toHaveProperty('security_opt');
    expect(svc).not.toHaveProperty('user');
    expect(at(svc, 'environment', 'AGENTLAB_ISOLATION')).toBe('sysbox');
    expect(strings(svc['devices'])).toContain('/dev/net/tun');
    expect(body['networks']).toEqual({ 'agentlab-sara': { external: true, name: 'agentlab-sara' } });
    for (const key of [
      'AGENT_ID',
      'AGENT_OWNER',
      'AGENTLAB_DOMAIN',
      'AGENTLAB_HUB_DOMAIN',
      'AGENTLAB_PAIR_HOST',
      'AGENTLAB_AUTH_MODE',
      'ANDROID_ENABLED',
      'ANDROID_SYSTEM_IMAGE',
    ]) {
      expect(rec(svc['environment'])).toHaveProperty(key);
    }
  });

  test('the file manager sidecar', () => {
    const files = rec(at(agentDoc(cfg, 0), 'services', 'files'));
    expect(files['image']).toBe(pins.versions().images.filebrowser);
    expect(files['user']).toBe('1000:1000');
    expect(Object.keys(rec(files['networks']))).toEqual(['agentlab-sara']);
    expect(strings(files['volumes'])).toContain('/srv/agentlab/agents/sara/home:/home-agent:ro');
    expect(strings(files['volumes'])).toContain('/srv/agentlab/agents/sara/workspace:/workspace');
    expect(files).not.toHaveProperty('ports');
    expect(String(at(routers, 'sara-files', 'rule'))).toContain('PathPrefix(`/_agentlab/files`)');
    expect(rec(routers['sara-files'])).not.toHaveProperty('middlewares');
    expect(at(edge, 'http', 'services', 'sara-files', 'loadBalancer', 'servers')).toEqual([
      { url: 'http://files-sara:80' },
    ]);
    const conf = render.filesConfig();
    for (const line of ['baseURL: /_agentlab/files', 'noauth: true', 'showHidden: true', 'folderName: node_modules']) {
      expect(conf).toContain(line);
    }
  });

  test('unconfined and android', () => {
    const c = resolve(BASE, { cluster__isolation: 'unconfined', android__enabled: true });
    const kvm = spyOn(render.host, 'kvmGid').mockReturnValue(993);
    const svc = rec(at(agentDoc(c, 0), 'services', 'agent'));
    kvm.mockRestore();
    expect(svc).not.toHaveProperty('runtime');
    expect(strings(svc['security_opt'])).toContain('seccomp=unconfined');
    expect(at(svc, 'environment', 'AGENTLAB_ISOLATION')).toBe('unconfined');
    expect(strings(svc['devices'])).toContain('/dev/kvm');
    expect(svc['group_add']).toEqual(['993']);
    expect(strings(svc['volumes']).some((v) => v.endsWith(':/opt/android-sdk:ro'))).toBe(true);
  });

  test('tinyauth runs before the gate', () => {
    const c = resolve(
      `${BASE.replace('mode = "cloudflare-access"', 'mode = "tinyauth"')}
[auth.tinyauth]
domain = "login.example.com"
google_client_id_file = "/s/id"
google_client_secret_file = "/s/secret"
`,
    );
    const e = render.edge(c);
    expect(at(e, 'http', 'routers', 'in-agent', 'middlewares')).toEqual(['site-agent', 'tinyauth', 'gate']);
    expect(rec(at(e, 'http', 'middlewares', 'site-agent', 'headers', 'customRequestHeaders'))).toHaveProperty(
      'Remote-Email',
    );
    expect(at(e, 'http', 'routers', 'in-agent', 'tls')).toEqual({ certResolver: 'le' });
    const core = render.core(c).services;
    expect(String(at(core, 'tinyauth', 'image'))).toBe(pins.versions().images.tinyauth);
    expect(String(at(core, 'tinyauth', 'environment', 'OAUTH_WHITELIST'))).toContain('boss@example.com');
    expect(strings(at(core, 'edge', 'ports'))).toContain('80:80');
    c.auth.allow_domains = ['example.com'];
    const whitelist = String(at(render.core(c).services, 'tinyauth', 'environment', 'OAUTH_WHITELIST')).split(',');
    expect(whitelist).toContain('boss@example.com');
    expect(whitelist).toContain('/^[^@]+@example\\.com$/');
  });

  test('tailscale uses entrypoints, not hosts', () => {
    const c = resolve(
      BASE.replace('mode = "cloudflare-access"', 'mode = "tailscale"').replace(
        'hub_domain = "agents-hub.example.com"\n',
        '',
      ),
    );
    expect(c.hub_domain).toBe(c.domain);
    const r = rec(at(render.edge(c), 'http', 'routers'));
    expect(at(r, 'in-hub', 'entryPoints')).toEqual(['hubingress']);
    expect(at(r, 'in-agent', 'entryPoints')).toEqual(['ingress']);
    expect(strings(at(render.edgeService(c), 'ports'))).toContain('127.0.0.1:8090:8090');
  });

  test('published ports render', () => {
    const text = `${BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"').replace(
      'mode = "cloudflare-access"',
      'mode = "none"',
    )}\n[agents.publish]\nt3 = 7101\nterminal = 7104\nfiles = 7105\n`;
    const c = resolve(text, { cluster__publish_address: '0.0.0.0', hub__publish: 7190 });
    const services = at(agentDoc(c, 1), 'services');
    expect(at(services, 'agent', 'ports')).toEqual(['0.0.0.0:7101:3773', '0.0.0.0:7104:7681']);
    expect(at(services, 'files', 'ports')).toEqual(['0.0.0.0:7105:80']);
    expect(at(render.core(c).services, 'hub', 'ports')).toEqual(['0.0.0.0:7190:8080']);
  });

  test('the firewall names every agent', () => {
    const rules = render.firewall(cfg);
    expect(rules).toContain('elements = { 10.207.1.2, 10.207.2.2 }');
    expect(rules).toContain('ip daddr 10.207.0.0/16 ct state new counter drop');
    expect(rules).toContain('ip saddr @agents ct state established,related accept');
    expect(rules.indexOf('delete table inet agentlab')).toBeLessThan(rules.indexOf('table inet agentlab {'));
  });

  // a clean stop (Docker or WSL restarting) must not leave a service down
  test('every service of every stack comes back after Docker restarts', () => {
    const c = resolve(`${BASE}\n[[companions]]\nname = "both"\nagent = "sara"\napps = ["whatsapp", "slack"]\n`);
    const docs: [string, Rec][] = [
      ['core', render.core(c)],
      ['docket', render.docket(c)],
      ['bark', render.bark(c)],
      ...c.agents.map((a, i): [string, Rec] => [`agent ${a.id}`, agentDoc(c, i)]),
      ['companion', companionDoc(c, 0)],
    ];
    const policies = docs.flatMap(([stack, doc]) =>
      Object.entries(rec(doc['services'])).map(([name, svc]) => [`${stack}/${name}`, rec(svc)['restart']]),
    );
    expect(policies.map(([name]) => name)).toContain('companion/whatsapp');
    expect(policies.filter(([, restart]) => restart !== 'unless-stopped')).toEqual([]);
  });

  test("a companion runs the agent's checkout read-only", () => {
    const c = resolve(`${BASE}\n[[companions]]\nname = "helper"\nagent = "sara"\n`);
    const svc = rec(at(companionDoc(c, 0), 'services', 'companion'));
    expect(strings(svc['volumes'])).toContain('/srv/agentlab/agents/sara/workspace/companions/helper:/app:ro');
    expect(svc['restart']).toBe('unless-stopped');
    expect(svc['user']).toBe('1000:1000');
    expect(at(svc, 'environment', 'COMPANION_APPS')).toBe('slack');
    const sara = c.agents[0];
    if (!sara) throw new Error('no sara');
    expect(apply.companionList(c, sara)).toEqual([{ name: 'helper', display_name: 'helper', apps: ['slack'] }]);
  });

  test("the containers' environment names", () => {
    const example = Bun.TOML.parse(readFileSync(EXAMPLE, 'utf8')) as Rec;
    example['companions'] = [{ name: 'helper', agent: 'admin', apps: ['slack', 'telegram'] }];
    const c = config.resolve(example, {}, { companions: [], seeded: [] });
    const core = render.core(c).services;
    expect(Object.keys(rec(at(core, 'gate', 'environment'))).sort()).toEqual([
      'AGENTLAB_CLUSTER',
      'GATE_SECRETS',
      'TZ',
    ]);
    expect(Object.keys(rec(at(core, 'hub', 'environment'))).sort()).toEqual([
      'AGENTLAB_QUEUE',
      'HUB_CONFIG',
      'HUB_DOCKET_URL',
      'TZ',
    ]);
    expect(Object.keys(rec(at(agentDoc(c, 0), 'services', 'agent', 'environment'))).sort()).toEqual([
      'AGENTLAB_AUTH_MODE',
      'AGENTLAB_DOMAIN',
      'AGENTLAB_HUB_DOMAIN',
      'AGENTLAB_ISOLATION',
      'AGENTLAB_ON_BUSY',
      'AGENTLAB_PAIR_HOST',
      'AGENTLAB_PUBLISHED',
      'AGENTLAB_PUBLISHED_HUB',
      'AGENTLAB_QUEUE',
      'AGENTLAB_UPDATE_HOURS',
      'AGENTLAB_UPDATE_WAIT_HOURS',
      'AGENTLAB_WAIT_NETWORK',
      'AGENT_ID',
      'AGENT_OWNER',
      'ANDROID_ENABLED',
      'ANDROID_SDK_ROOT',
      'ANDROID_SYSTEM_IMAGE',
      'TZ',
    ]);
    expect(Object.keys(rec(at(companionDoc(c, 0), 'services', 'companion', 'environment'))).sort()).toEqual([
      'AGENTLAB_QUEUE',
      'COMPANION_AGENT',
      'COMPANION_APPS',
      'COMPANION_AUTO_REPLY_APPS',
      'COMPANION_AUTO_REPLY_BASE_URL',
      'COMPANION_AUTO_REPLY_KEY_FILE',
      'COMPANION_AUTO_REPLY_MODEL',
      'COMPANION_AUTO_REPLY_PROVIDER',
      'COMPANION_AUTO_REPLY_THRESHOLD',
      'COMPANION_ID',
      'COMPANION_NAME',
      'TZ',
    ]);
  });

  test("a companion's auto-reply settings: env always, the key in a folder that always exists", () => {
    const comp = `${BASE}\n[[companions]]\nname = "helper"\nagent = "sara"\n`;
    const folder = '/srv/agentlab/secrets/companions/helper/auto-reply:/run/auto-reply:ro';
    const plain = rec(at(companionDoc(resolve(comp), 0), 'services', 'companion'));
    expect(at(plain, 'environment', 'COMPANION_AUTO_REPLY_APPS')).toBe('');
    expect(at(plain, 'environment', 'COMPANION_AUTO_REPLY_PROVIDER')).toBe('typesafe');
    expect(at(plain, 'environment', 'COMPANION_AUTO_REPLY_MODEL')).toBe('jev-latest');
    expect(at(plain, 'environment', 'COMPANION_AUTO_REPLY_THRESHOLD')).toBe('0.6');
    expect(at(plain, 'environment', 'COMPANION_AUTO_REPLY_KEY_FILE')).toBe('/run/auto-reply/key');
    expect(at(plain, 'environment', 'COMPANION_AUTO_REPLY_BASE_URL')).toBe('');
    expect(strings(plain['volumes'])).toContain(folder);

    const url = 'http://host.docker.internal:11435';
    const c = resolve(
      `${comp}\n[auto_reply]\napps = ["slack", "discord"]\nprovider = "ollaya"\nthreshold = 0.75\nbase_url = "${url}"\n`,
    );
    const svc = rec(at(companionDoc(c, 0), 'services', 'companion'));
    expect(at(svc, 'environment', 'COMPANION_AUTO_REPLY_APPS')).toBe('slack,discord');
    expect(at(svc, 'environment', 'COMPANION_AUTO_REPLY_PROVIDER')).toBe('ollaya');
    expect(at(svc, 'environment', 'COMPANION_AUTO_REPLY_MODEL')).toBe('laya:latest');
    expect(at(svc, 'environment', 'COMPANION_AUTO_REPLY_THRESHOLD')).toBe('0.75');
    expect(at(svc, 'environment', 'COMPANION_AUTO_REPLY_BASE_URL')).toBe(url);
    expect(strings(svc['volumes'])).toContain(folder);
  });

  test('a companion on several apps tells its container home first, and bad lists are refused', () => {
    const c = resolve(`${BASE}\n[[companions]]\nname = "both"\nagent = "sara"\napps = ["telegram", "slack"]\n`);
    const env = rec(at(companionDoc(c, 0), 'services', 'companion', 'environment'));
    expect(env['COMPANION_APPS']).toBe('telegram,slack');
    expect(env).not.toHaveProperty('COMPANION_APP');
    const sara = c.agents[0];
    if (!sara) throw new Error('no sara');
    expect(apply.companionList(c, sara)[0]?.apps).toEqual(['telegram', 'slack']);
    for (const [bad, why] of [
      ['apps = ["irc"]', 'not one of'],
      ['apps = []', 'non-empty list'],
      ['apps = "slack"', 'non-empty list'],
      ['apps = ["slack", "slack"]', 'twice'],
      ['app = "telegram"', "unknown key 'app'"],
      ['kind = "telegram"', "unknown key 'kind'"],
    ] as const) {
      expect(problems(`${BASE}\n[[companions]]\nname = "x"\nagent = "sara"\n${bad}\n`)).toContain(why);
    }
  });

  test('a cluster.toml from before apps is rewritten, so an unattended update goes on', () => {
    const old = '[[companions]]\nname = "leafy"\nagent = "sara"\nkind = "slack"    # its app\n\n[agents]\nkind = "x"\n';
    expect(migrateToml(old)).toBe(
      '[[companions]]\nname = "leafy"\nagent = "sara"\napps = ["slack"]    # its app\n\n[agents]\nkind = "x"\n',
    );
    expect(migrateToml('[[companions]]\napp = "telegram"\n')).toBe('[[companions]]\napps = ["telegram"]\n');
    const [d, done] = tempDir();
    try {
      const path = `${d}/cluster.toml`;
      const text = BASE.replace('data = "/srv/agentlab"', `data = "${d}"`);
      writeFileSync(path, `${text}\n[[companions]]\nname = "leafy"\nagent = "sara"\nkind = "slack"\n`);
      expect(config.load(path).companions[0]?.apps).toEqual(['slack']);
      expect(readFileSync(path, 'utf8')).toContain('apps = ["slack"]');
      expect(existsSync(`${path}.before-migrate`)).toBe(true);
    } finally {
      done();
    }
  });

  test('the state file from before apps is migrated', () => {
    const entries = [
      { name: 'old', agent: 'sara', display_name: 'Old', kind: 'telegram' },
      { name: 'older', agent: 'sara', display_name: 'Older' },
      { name: 'leafy', agent: 'sara', app: 'slack', kind: 'slack' },
      { name: 'new', agent: 'sara', apps: ['slack', 'telegram'] },
      { name: 'broken', agent: 'sara', apps: ['irc'] },
    ];
    const warned: string[] = [];
    const got = fromState(entries, ['sara'], (m) => warned.push(m));
    expect(got.map((c) => [c.name, c.apps])).toEqual([
      ['old', ['telegram']],
      ['older', ['slack']],
      ['leafy', ['slack']],
      ['new', ['slack', 'telegram']],
    ]);
    expect(warned.join('\n')).toContain('broken');
  });

  test('one agent runs a Slack and a Telegram companion side by side', () => {
    const c = resolve(
      `${BASE}\n[[companions]]\nname = "slacker"\nagent = "sara"\napps = ["slack"]\n` +
        '\n[[companions]]\nname = "gram"\nagent = "sara"\napps = ["telegram"]\n',
    );
    const docs = { slacker: companionDoc(c, 0), gram: companionDoc(c, 1) };
    expect(docs.slacker).not.toEqual(docs.gram);
    const env = (n: 'slacker' | 'gram'): Rec => rec(at(docs[n], 'services', 'companion', 'environment'));
    expect([env('slacker')['COMPANION_APPS'], env('gram')['COMPANION_APPS']]).toEqual(['slack', 'telegram']);
    expect([env('slacker')['COMPANION_ID'], env('gram')['COMPANION_ID']]).toEqual(['slacker', 'gram']);
    expect(new Set([env('slacker')['COMPANION_AGENT'], env('gram')['COMPANION_AGENT']])).toEqual(new Set(['sara']));
    for (const n of ['slacker', 'gram'] as const) {
      const vols = strings(at(docs[n], 'services', 'companion', 'volumes'));
      expect(vols).toContain(`/srv/agentlab/agents/sara/workspace/companions/${n}:/app:ro`);
      expect(vols).toContain(`/srv/agentlab/companions/${n}:/data`);
      expect(vols.some((v) => v.startsWith(`/srv/agentlab/secrets/companions/${n}:`))).toBe(true);
      // its own queue beside it, no bridge
      expect(Object.keys(rec(at(docs[n], 'services'))).sort()).toEqual(['companion', 'queue']);
    }
    const sara = c.agents[0];
    if (!sara) throw new Error('no sara');
    expect(apply.companionList(c, sara)).toEqual([
      { name: 'slacker', display_name: 'slacker', apps: ['slack'] },
      { name: 'gram', display_name: 'gram', apps: ['telegram'] },
    ]);
    const stacks = render.stacks(c);
    expect(stacks.has('agentlab-companion-slacker') && stacks.has('agentlab-companion-gram')).toBe(true);
  });

  test('a Discord companion is one container and its queue, with no bridge', () => {
    const c = resolve(`${BASE}\n[[companions]]\nname = "dc"\nagent = "sara"\napps = ["discord", "slack"]\n`);
    const doc = companionDoc(c, 0);
    expect(Object.keys(rec(at(doc, 'services'))).sort()).toEqual(['companion', 'queue']);
    expect(rec(at(doc, 'services', 'companion', 'environment'))['COMPANION_APPS']).toBe('discord,slack');
    expect(rec(at(doc, 'services', 'companion'))['networks']).toEqual({
      'agentlab-sara': { aliases: ['companion-dc'] },
    });
    expect(strings(at(doc, 'services', 'companion', 'volumes'))).toContain(
      '/srv/agentlab/secrets/companions/dc:/secrets:ro',
    );
    const sara = c.agents[0];
    if (!sara) throw new Error('no sara');
    expect(apply.companionList(c, sara)).toEqual([{ name: 'dc', display_name: 'dc', apps: ['discord', 'slack'] }]);
  });

  test('a WhatsApp companion runs its bridge on a network only the two share', () => {
    const c = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\napps = ["slack", "whatsapp"]\n`);
    const doc = companionDoc(c, 0);
    const comp = rec(at(doc, 'services', 'companion'));
    const bridge = rec(at(doc, 'services', 'whatsapp'));
    expect(comp['networks']).toEqual({ 'agentlab-sara': { aliases: ['companion-leafy'] }, whatsapp: {} });
    expect(bridge['networks']).toEqual(['whatsapp']); // not the agent's: the agent can never send as the owner
    expect(at(doc, 'networks', 'whatsapp')).toEqual({}); // the stack's own, not external
    expect(bridge).not.toHaveProperty('ports');
    expect(bridge).not.toHaveProperty('labels');
    expect(bridge['image']).toBe(pins.versions().images.gowa);
    expect(pins.versions().images.gowa).toMatch(/:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
    expect([bridge['user'], bridge['entrypoint'], bridge['command']]).toEqual([
      '1000:1000',
      ['/app/whatsapp'],
      ['rest'],
    ]);
    expect(bridge['volumes']).toEqual([
      '/srv/agentlab/whatsapp/leafy:/app/storages', // the session: outside the folder the hub mounts
      '/srv/agentlab/secrets/companions/leafy/whatsapp-gowa.env:/app/.env:ro',
    ]);
    const env = rec(bridge['environment']);
    expect(env['WHATSAPP_WEBHOOK']).toBe('http://companion:8791/whatsapp');
    for (const k of ['APP_UI_ENABLED', 'MCP_ENABLED', 'WHATSAPP_AUTO_MARK_READ', 'WHATSAPP_PRESENCE_PULSE_ENABLED']) {
      expect(env[k]).toBe('false');
    }
    expect(env).not.toHaveProperty('APP_BASIC_AUTH'); // secrets only in the .env file, never in the compose file
    expect(env).not.toHaveProperty('WHATSAPP_WEBHOOK_SECRET');
    expect(env['APP_OS']).toBe('leafy');
    expect(yaml.dump(render.stamped(doc))).toContain('whatsapp');
  });

  test("a WhatsApp companion's bridge keys and session folder are made once", async () => {
    const [d, done] = tempDir();
    try {
      const c = resolve(
        `${BASE.replace('data = "/srv/agentlab"', `data = "${d}"`)}\n[[companions]]\nname = "leafy"\nagent = "sara"\napps = ["whatsapp"]\n`,
      );
      const comp = c.companions[0];
      if (!comp) throw new Error('no companion');
      const keys = `${d}/secrets/companions/leafy/whatsapp-gowa.env`;
      await apply.whatsappFiles(c, comp, new Plan(false));
      const first = readFileSync(keys, 'utf8');
      await apply.whatsappFiles(c, comp, new Plan(false));
      expect(first).toMatch(/^APP_BASIC_AUTH=companion:[0-9a-f]{32}\nWHATSAPP_WEBHOOK_SECRET=[0-9a-f]{64}\n$/);
      expect(readFileSync(keys, 'utf8')).toBe(first); // never overwritten
      expect(statSync(keys).mode & 0o777).toBe(0o600);
      expect(statSync(`${d}/whatsapp/leafy`).mode & 0o777).toBe(0o700);
      expect(statSync(`${d}/whatsapp`).mode & 0o777).toBe(0o700);
    } finally {
      done();
    }
  });

  test('go literal', () => {
    expect(render.goLiteral('a.b+c@x.io')).toBe('a\\.b\\+c@x\\.io');
    expect(new RegExp(`^${render.goLiteral('a.b')}$`).test('a.b')).toBe(true);
    expect(new RegExp(`^${render.goLiteral('a.b')}$`).test('axb')).toBe(false);
  });

  test('every file renders', () => {
    const files = render.allFiles(cfg);
    expect(files.has('compose/agentlab-core/docker-compose.yml')).toBe(true);
    expect(files.has('compose/agentlab-agent-omar/docker-compose.yml')).toBe(true);
    expect(files.has('compose/agentlab-docket/docker-compose.yml')).toBe(true);
    expect(files.get('edge/dynamic.yml')?.startsWith('# GENERATED')).toBe(true);
  });
});

describe('Rendering: queues and Docket', () => {
  const cfg = resolve(`${BASE}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);

  test('every stack has its own queue: persistent, on no network, reached by its socket', () => {
    const names = render.queues(cfg).map(([n]) => n);
    for (const n of ['hub', 'docket', 'companion-leafy']) expect(names).toContain(n);
    for (const doc of [render.core(cfg).services['queue'], at(companionDoc(cfg, 0), 'services', 'queue')]) {
      expect(at(doc, 'network_mode')).toBe('none');
      expect(JSON.stringify(at(doc, 'command'))).toContain('appendonly');
    }
    expect(strings(at(companionDoc(cfg, 0), 'services', 'queue', 'volumes'))).toContain(
      '/srv/agentlab/queues/companion-leafy:/queue',
    );
  });

  test("every queue's Valkey keeps an append-only file synced each second, so a crash loses at most a second of jobs", () => {
    const durable = (text: string): boolean => /--appendonly"?,? ?"?yes.*--appendfsync"?,? ?"?everysec/.test(text);
    const docs = [
      render.core(cfg).services['queue'],
      at(render.docket(cfg), 'services', 'queue'),
      at(companionDoc(cfg, 0), 'services', 'queue'),
    ];
    for (const doc of docs) expect(durable(JSON.stringify(at(doc, 'command')))).toBe(true);
    const repo = `${import.meta.dir}/../../..`;
    // the agents' own queue (supervisord in the image) and the host's (its systemd unit)
    for (const file of ['image/supervisord.conf', 'host/systemd/agentlab-queue.service']) {
      const line = readFileSync(`${repo}/${file}`, 'utf8')
        .split('\n')
        .find((l) => l.includes('valkey-server') || l.includes('@VALKEY@'));
      expect(durable(line ?? '')).toBe(true);
    }
  });

  test('the Docket stack shares a network with the hub and joins every agent', async () => {
    const doc = render.docket(cfg);
    expect(Object.keys(rec(at(doc, 'services', 'docket', 'networks')))).toEqual(['agentlab-docket']);
    expect(Object.keys(rec(at(render.core(cfg).services, 'hub', 'networks')))).toContain('agentlab-docket');
    expect(at(doc, 'services', 'queue', 'network_mode')).toBe('none');
    expect([...render.stacks(cfg).keys()]).toContain(render.DOCKET_STACK);
    // the agents' networks are joined after each deploy, as the edge, gate and hub do
    const run = spyOn(util, 'run').mockImplementation((cmd) => {
      if (cmd[1] === 'ps') return [0, String(cmd).includes('service=docket') ? 'd1' : ''];
      return [0, `running ${JSON.stringify({ 'agentlab-docket': {}, 'agentlab-sara': {} })}`];
    });
    try {
      await deploy.connect(cfg, new Plan(true));
    } finally {
      run.mockRestore();
    }
    expect(OUT.changes.map((c) => c.command)).toEqual([
      ['docker', 'network', 'connect', '--alias', 'docket', 'agentlab-omar', 'd1'],
    ]);
  });
});

describe('Migration (rendering)', () => {
  test('the services stop on SIGTERM', () => {
    const services = render.core(resolve(ONE)).services;
    expect(at(services, 'hub', 'init')).toBe(true);
    expect(at(services, 'gate', 'init')).toBe(true);
  });

  test('phone pushes and hub state on the host', () => {
    const hub = render.core(resolve(ONE)).services['hub'];
    expect(rec(at(hub, 'environment'))).not.toHaveProperty('BARK_URL');
    expect(strings(at(hub, 'volumes'))).toContain('/srv/agentlab/hub/data:/data');
    expect(render.core(resolve(ONE))).not.toHaveProperty('volumes');
    const cfg = resolve(ONE, {
      hub__bark_url: 'http://host.docker.internal:7192/',
      hub__bark_public: 'http://phone:7192',
    });
    const h = render.core(cfg).services['hub'];
    expect(at(h, 'environment', 'BARK_URL')).toBe('http://host.docker.internal:7192');
    expect(at(h, 'environment', 'BARK_PUBLIC')).toBe('http://phone:7192');
    expect(strings(at(h, 'extra_hosts'))).toContain('host.docker.internal:host-gateway');
    expect(JSON.parse(config.toJson(cfg))).not.toHaveProperty('bark');
    expect(problems(ONE, { hub__bark_url: 'host:7192' })).toContain('bark_url');
    expect(render.stacks(cfg).has('agentlab-bark')).toBe(false); // a Bark server elsewhere: none of agentlab's own
  });

  test('agentlab can run the Bark server itself in a stack of its own', () => {
    const cfg = resolve(ONE, { hub__bark_port: 7192, hub__bark_public: 'http://phone:7192' });
    expect([...render.stacks(cfg).keys()].slice(0, 2)).toEqual(['agentlab-core', 'agentlab-bark']);
    expect(coolify.environmentOf('bark', null, cfg)).toBe('core');
    const bark = rec(at(render.bark(cfg), 'services', 'bark'));
    expect(bark['ports']).toEqual(['7192:8080']); // every interface: the phone registers with it directly
    expect(strings(bark['volumes'])).toContain('/srv/agentlab/bark:/data');
    expect(bark).not.toHaveProperty('entrypoint');
    expect(at(render.core(cfg).services, 'hub', 'environment', 'BARK_URL')).toBe('http://host.docker.internal:7192');
    expect(render.allFiles(cfg).has('compose/agentlab-bark/docker-compose.yml')).toBe(true);
    expect(problems(ONE, { hub__bark_port: 70000 })).toContain('[hub] bark_port: 70000 is not a port number');
  });

  test('on a private network Bark is a private name with no gate and no open port', () => {
    const cfg = resolve(HTTPS, { hub__bark_port: 7192, cloudflare__zone: 'example.com' });
    expect(cfg.bark.hostname).toBe('bark.example.com');
    expect(cfg.bark.public).toBe('https://bark.example.com');
    expect(cfg.bark.url).toBe('http://bark:8080');
    expect(render.privateNames(cfg)).toContain('bark.example.com');
    expect(cloudflare.privateHosts(cfg)).not.toContain('bark.example.com');
    expect(render.publicHosts(cfg)).not.toContain('bark.example.com');
    expect(strings(at(render.core(cfg).services, 'cloudflared', 'extra_hosts'))).toContain(
      `bark.example.com:${render.EDGE_IP}`,
    );
    const bark = render.bark(cfg);
    expect(at(bark, 'services', 'bark', 'ports')).toEqual(['127.0.0.1:7192:8080']);
    expect(at(bark, 'services', 'bark', 'networks')).toEqual({ 'agentlab-edge': { aliases: ['bark'] } });
    expect(at(bark, 'networks')).toEqual({ 'agentlab-edge': { external: true, name: 'agentlab-edge' } });
    const dynamic = at(render.edge(cfg), 'http');
    const router = rec(at(dynamic, 'routers', 'bark'));
    expect(router['rule']).toBe('Host(`bark.example.com`)');
    expect(router['entryPoints']).toEqual(['websecure']);
    expect(router['tls']).toEqual({ certResolver: 'le', domains: [{ main: '*.example.com' }] });
    expect(router['middlewares']).toEqual(['strip']);
    expect(at(dynamic, 'services', 'bark', 'loadBalancer', 'servers')).toEqual([{ url: 'http://bark:8080' }]);
    const plain = resolve(BASE, { hub__bark_port: 7192, hub__bark_hostname: 'push.example.com' });
    expect(plain.bark.public).toBe('http://push.example.com');
    expect(at(render.edge(plain), 'http', 'routers', 'bark', 'entryPoints')).toEqual(['ingress']);
    expect(resolve(BASE, { hub__bark_port: 7192 }).bark.hostname).toBe('bark.example.com');
    expect(problems(BASE, { hub__bark_port: 7192, hub__bark_hostname: 'agents-hub.example.com' })).toContain(
      'collides',
    );
    expect(problems(BASE, { hub__bark_hostname: 'bark.example.com' })).toContain('needs bark_port');
    expect(problems(PUBLIC, { hub__bark_port: 7192, hub__bark_hostname: 'bark.example.com' })).toContain(
      'needs bark_port',
    );
    expect(resolve(PUBLIC, { hub__bark_port: 7192 }).bark.hostname).toBe('');
  });

  test('the hub mounts the storage root, not each agent', () => {
    const hub = render.core(resolve(ONE)).services['hub'];
    expect(strings(at(hub, 'volumes'))).toContain('/srv/agentlab/agents:/srv/agentlab/agents');
    const more = resolve(ONE.replace('id = "sara"', 'id = "sara2"'));
    expect(at(render.core(more).services, 'hub', 'volumes')).toEqual(at(hub, 'volumes'));
    const pp = render.core(resolve(ONE, { storage__mode: 'per-person' })).services['hub'];
    expect(strings(at(pp, 'volumes'))).toContain('/srv/agentlab/people:/srv/agentlab/people');
    expect(strings(at(pp, 'volumes'))).toContain(
      '/srv/agentlab/people/sara-example-com:/srv/agentlab/people/sara-example-com',
    );
    const samePerson = resolve(ONE.replace('id = "sara"', 'id = "sara2"'), { storage__mode: 'per-person' });
    expect(at(render.core(samePerson).services, 'hub', 'volumes')).toEqual(at(pp, 'volumes'));
  });

  test("tailscale's hub address carries its port", () => {
    const one = ONE.replace('hub_domain = "agents-hub.example.com"\n', '');
    const c = resolve(one);
    expect(at(agentDoc(c, 0), 'services', 'agent', 'environment', 'AGENTLAB_HUB_DOMAIN')).toBe(
      'agents.example.com:8443',
    );
    const cf = resolve();
    expect(at(agentDoc(cf, 0), 'services', 'agent', 'environment', 'AGENTLAB_HUB_DOMAIN')).toBe(
      'agents-hub.example.com',
    );
  });
});

describe('Yaml', () => {
  test('ambiguous strings are quoted', () => {
    const out = yaml.dump({ a: 'yes', b: '8080:80', c: 'plain', d: true, e: [], f: [{ x: 1, z: 'n' }] });
    expect(out).toContain('a: "yes"');
    expect(out).toContain('b: "8080:80"');
    expect(out).toContain('c: plain');
    expect(out).toContain('d: true');
    expect(out).toContain('e: []');
    expect(out).toContain('  - x: 1\n    z: "n"');
    expect(yaml.dump({ y: 1 })).toContain('"y": 1');
  });
});

describe('TomlEdits', () => {
  const TEXT = `# keep me
[auth]
mode = "cloudflare-access"   # how people sign in

[auth.cloudflare]
team = "example"
audience = ""                # filled in by setup

[[agents]]
id = "sara"
owner = "sara@example.com"

[[agents]]
id = "omar"   # the second
owner = "omar@example.com"

# about android
[android]
enabled = true
`;
  const agentsOf = (text: string): Rec[] => (Bun.TOML.parse(text) as { agents: Rec[] }).agents;

  test('add after the last agent', () => {
    const out = tomledit.addAgent(TEXT, 'lina', 'lina@example.com');
    expect(agentsOf(out).map((a) => a['id'])).toEqual(['sara', 'omar', 'lina']);
    expect(out.indexOf('id = "lina"')).toBeLessThan(out.indexOf('# about android'));
  });

  test('remove keeps the comments of the next section', () => {
    const out = tomledit.removeAgent(TEXT, 'omar');
    expect(agentsOf(out).map((a) => a['id'])).toEqual(['sara']);
    expect(out).toContain('# about android');
    expect(out).toContain('# keep me');
    expect(() => tomledit.removeAgent(TEXT, 'nobody')).toThrow();
  });

  test("remove takes the agent's own subtables", () => {
    const text = TEXT.replace(
      'owner = "sara@example.com"\n',
      'owner = "sara@example.com"\n\n[agents.publish]\nt3 = 7101\n',
    );
    const out = tomledit.removeAgent(text, 'sara');
    expect(out).not.toContain('7101');
    expect(agentsOf(out).map((a) => a['id'])).toEqual(['omar']);
    expect(agentsOf(tomledit.removeAgent(text, 'omar'))[0]?.['publish']).toEqual({ t3: 7101 });
  });

  test('agent limits are set and dropped', () => {
    const added = tomledit.addAgent(TEXT, 'lina', 'lina@example.com', { memory: '8g', cpus: 2 });
    expect(agentsOf(added)[2]).toEqual({ id: 'lina', owner: 'lina@example.com', memory: '8g', cpus: 2 });
    const out = tomledit.setAgentKey(TEXT, 'omar', 'memory', '16g');
    expect(agentsOf(out)[1]?.['memory']).toBe('16g');
    const again = tomledit.setAgentKey(out, 'omar', 'memory', '20g');
    expect(again.split('memory =').length - 1).toBe(1);
    expect(agentsOf(tomledit.setAgentKey(again, 'omar', 'memory', null))[1]).not.toHaveProperty('memory');
    expect(again).toContain('# the second');
    expect(() => tomledit.setAgentKey(TEXT, 'nobody', 'cpus', 2)).toThrow();
  });

  test("an agent's limit goes in its own block, not in its [agents.publish]", () => {
    const text = TEXT.replace(
      'owner = "sara@example.com"\n',
      'owner = "sara@example.com"\n# its ports\n[agents.publish]\nt3 = 7101\ncpus = 7102\n',
    );
    const out = tomledit.setAgentKey(text, 'sara', 'cpus', 2);
    expect(agentsOf(out)[0]?.['cpus']).toBe(2);
    expect(agentsOf(out)[0]?.['publish']).toEqual({ t3: 7101, cpus: 7102 });
    expect(agentsOf(tomledit.setAgentKey(out, 'sara', 'cpus', null))[0]?.['publish']).toEqual({ t3: 7101, cpus: 7102 });
  });

  test('set key keeps the comment', () => {
    const out = tomledit.setKey(TEXT, 'auth.cloudflare', 'audience', 'abc123');
    expect(out).toContain('audience = "abc123"                # filled in by setup');
    expect(at(Bun.TOML.parse(out), 'auth', 'cloudflare', 'audience')).toBe('abc123');
    expect(at(Bun.TOML.parse(tomledit.setKey(TEXT, 'backups', 'keep_days', 7)), 'backups', 'keep_days')).toBe(7);
  });
});
