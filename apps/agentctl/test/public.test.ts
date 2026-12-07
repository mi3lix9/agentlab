// [public]: agents' public URLs. Config, the edge and tunnel container it renders, and its Cloudflare setup on apply
// (its own tunnel and wildcard DNS) against a fake account.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { PUBLIC_EDGE, PUBLIC_EDGE_FILE, PUBLIC_VIEW, TRAVERSAL, type PublicRoute } from '@agentlab/cluster';
import * as apply from '../src/apply.ts';
import * as cloudflare from '../src/cloudflare.ts';
import * as config from '../src/config.ts';
import * as render from '../src/render.ts';
import { OUT, Plan } from '../src/util.ts';
import { FakeCloudflare } from './fake-cloudflare.ts';
import { at, BASE, ONE, problems, quiet, resolve, tempDir } from './helpers.ts';

const FLAT = '\n[public]\nenabled = true\nhostname = "{name}-{agent}.example.com"\n';
const NESTED = '\n[public]\nenabled = true\nhostname = "{name}.{agent}.pub.example.com"\n';
const NONE = ONE.replace('mode = "tailscale"', 'mode = "none"');

type Rec = Record<string, unknown>;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

describe('[public] config', () => {
  test('off by default; on with a pattern; the zone found from [cloudflare] or the pattern', () => {
    expect(resolve().public).toEqual({ enabled: false, zone: '', hostname: '' });
    expect(resolve(BASE + FLAT).public).toEqual({
      enabled: true,
      zone: 'example.com',
      hostname: '{name}-{agent}.example.com',
    });
    const zoned = `${BASE}\n[cloudflare]\nzone = "example.com"\n${NESTED}`;
    expect(resolve(zoned).public.zone).toBe('example.com');
    expect(resolve(`${BASE}${NESTED}zone = "pub.example.com"\n`).public.zone).toBe('pub.example.com');
  });

  test('cluster.json carries it (the host and hub read it)', () => {
    const json = JSON.parse(config.toJson(resolve(BASE + FLAT))) as Rec;
    expect(json['public']).toEqual({ enabled: true, zone: 'example.com', hostname: '{name}-{agent}.example.com' });
  });

  test('problems are named', () => {
    expect(problems(`${BASE}\n[public]\nenabled = true\n`)).toContain('[public] hostname is required');
    expect(problems(`${BASE}\n[public]\nenabled = "yes"\nhostname = "{name}-{agent}.example.com"\n`)).toContain(
      '[public] enabled must be true or false',
    );
    expect(problems(`${BASE}\n[public]\nenabled = true\nhostname = "{agent}.example.com"\n`)).toContain('once each');
    expect(problems(`${BASE}${FLAT}zone = "other.org"\n`)).toContain('must end in .other.org');
    expect(problems(`${BASE}${FLAT}color = "red"\n`)).toContain("[public] unknown key 'color'");
    expect(problems(`${BASE}${FLAT}zone = "not a zone"\n`)).toContain('[public] zone must be a domain');
  });
});

describe('[public] rendering', () => {
  test('the edge gets a container-only `public` entrypoint; none when off', () => {
    const on = strings(render.edgeService(resolve(BASE + FLAT))['command']);
    expect(on).toContain('--entrypoints.public.address=:8091');
    expect(strings(render.edgeService(resolve(BASE + FLAT))['ports'])).toEqual(['127.0.0.1:8088:80']);
    expect(strings(render.edgeService(resolve())['command']).some((c) => c.includes('public.address'))).toBe(false);
  });

  test('cloudflared-public runs whenever [public] is on, in any auth mode, from its own token', () => {
    for (const text of [BASE, NONE, ONE]) {
      const services = render.core(resolve(text + FLAT)).services;
      const svc = services['cloudflared-public'] as Rec;
      expect(strings(svc['volumes'])).toEqual(['/srv/agentlab/secrets/cloudflared-public:/etc/cloudflared:ro']);
      expect(svc['extra_hosts']).toBeUndefined();
      expect(at(svc, 'networks', render.EDGE_NETWORK, 'aliases')).toEqual(['cloudflared-public']);
      expect(render.core(resolve(text)).services['cloudflared-public']).toBeUndefined();
    }
    // with auth "none" there is no other tunnel
    expect(render.core(resolve(NONE + FLAT)).services['cloudflared']).toBeUndefined();
  });

  test("no router of the cluster's own listens on the public entrypoint (none is without entryPoints)", () => {
    for (const text of [BASE, NONE, ONE]) {
      const routers = at(render.edge(resolve(text + FLAT)), 'http', 'routers') as Record<string, Rec>;
      for (const [name, r] of Object.entries(routers)) {
        expect([name, strings(r['entryPoints']).length > 0]).toEqual([name, true]);
        expect(strings(r['entryPoints'])).not.toContain('public');
      }
    }
  });

  test('allFiles: the routes file and the hub view, from the routes asked for', () => {
    const cfg = resolve(BASE + FLAT);
    const routes: PublicRoute[] = [{ agent: 'sara', name: 't3', port: 3773, path: '/api/hooks/', at: 1 }];
    const files = render.allFiles(cfg, routes);
    const edgeText = files.get(PUBLIC_EDGE_FILE) ?? '';
    const doc = JSON.parse(edgeText.slice(edgeText.indexOf('\n') + 1)) as Rec;
    expect(at(doc, 'http', 'routers', 'public-sara_t3')).toEqual({
      entryPoints: ['public'],
      rule: `Host(\`t3-sara.example.com\`) && PathPrefix(\`/api/hooks/\`) && !PathRegexp(\`${TRAVERSAL}\`)`,
      service: 'public-sara_t3',
      middlewares: ['public-strip'],
    });
    expect(at(doc, 'http', 'services', 'public-sara_t3', 'loadBalancer', 'servers', 0, 'url')).toBe(
      'http://agent-sara:3773',
    );
    expect(JSON.parse(files.get(PUBLIC_VIEW) ?? '')).toEqual([
      { agent: 'sara', name: 't3', port: 3773, path: '/api/hooks/', url: 'https://t3-sara.example.com/api/hooks/' },
    ]);
    // off: the file is still written, with no routes, so routes from before stop
    const off = render.allFiles(resolve(), routes).get(PUBLIC_EDGE_FILE) ?? '';
    expect(at(JSON.parse(off.slice(off.indexOf('\n') + 1)), 'http', 'routers')).toEqual({});
  });

  test('allFiles reads the routes from <data>/state', () => {
    const [tmp, done] = tempDir();
    try {
      mkdirSync(`${tmp}/state`);
      const route = { agent: 'omar', name: 'demo', port: 8080, path: '', at: 1 };
      writeFileSync(`${tmp}/state/public-routes.json`, JSON.stringify({ routes: [route] }));
      const cfg = resolve((BASE + NESTED).replace('data = "/srv/agentlab"', `data = "${tmp}"`));
      expect(JSON.parse(render.allFiles(cfg).get(PUBLIC_VIEW) ?? '')).toEqual(
        [{ ...route, url: 'https://demo.omar.pub.example.com', at: undefined }].map(({ at: _at, ...r }) => r),
      );
    } finally {
      done();
    }
  });
});

describe('[public] Cloudflare setup on apply', () => {
  let tmp: string;
  let done: () => void;
  let fake: FakeCloudflare;

  beforeEach(() => {
    [tmp, done] = tempDir();
    mkdirSync(`${tmp}/secrets`);
    writeFileSync(`${tmp}/secrets/cf.token`, 'api-token');
    fake = new FakeCloudflare();
    spyOn(globalThis, 'fetch').mockImplementation(fake.fetch as typeof fetch);
    quiet();
  });

  afterEach(() => {
    mock.restore();
    done();
    quiet();
  });

  const cfgOf = (text: string): config.Cluster =>
    resolve(
      `${text.replace('data = "/srv/agentlab"', `data = "${tmp}"`)}\n[cloudflare]\naccount_id = "acc"\n` +
        `api_token_file = "${tmp}/secrets/cf.token"\n`,
    );

  test('auth "none": its own tunnel, wildcard ingress to the public entrypoint, wildcard DNS, the token', async () => {
    const cfg = cfgOf(NONE + FLAT);
    await cloudflare.syncPublic(cfg, new Plan(false));
    expect(fake.tunnels.map((t) => t['name'])).toEqual(['agentlab-test-public']);
    expect(fake.configs['t1']).toEqual({
      config: { ingress: [{ hostname: '*.example.com', service: PUBLIC_EDGE }, { service: 'http_status:404' }] },
    });
    expect(fake.dns).toEqual([
      {
        type: 'CNAME',
        name: '*.example.com',
        content: 't1.cfargotunnel.com',
        proxied: true,
        comment: 'agentlab-test-public',
        id: 'd0',
      },
    ]);
    expect(readFileSync(`${tmp}/${cloudflare.PUBLIC_TOKEN}`, 'utf8')).toBe('tunnel-token');
  });

  test('a second run changes nothing; a new pattern swaps the DNS records', async () => {
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(false));
    const writes = fake.calls.filter(([m]) => m !== 'GET').length;
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(false));
    expect(fake.calls.filter(([m]) => m !== 'GET').length).toBe(writes);
    await cloudflare.syncPublic(cfgOf(NONE + NESTED), new Plan(false));
    expect(fake.dns.map((r) => String(r['name'])).toSorted((x, y) => x.localeCompare(y))).toEqual([
      '*.omar.pub.example.com',
      '*.sara.pub.example.com',
    ]);
  });

  test("it never touches the cluster's own tunnel, and refuses someone else's DNS record", async () => {
    fake.tunnels.push({ id: 'main', name: 'agentlab-test' });
    fake.configs['main'] = { config: { ingress: [{ service: 'http_status:404' }], 'warp-routing': { enabled: true } } };
    const before = structuredClone(fake.configs['main']);
    await cloudflare.syncPublic(cfgOf(BASE + FLAT), new Plan(false));
    expect(fake.configs['main']).toEqual(before);
    fake.dns = [{ id: 'x', type: 'A', name: '*.example.com', content: '1.2.3.4' }];
    const refused = await cloudflare.syncPublic(cfgOf(BASE + FLAT), new Plan(false)).then(
      () => null,
      (error: unknown) => error,
    );
    expect(String(refused)).toContain("not agentlab's");
  });

  test('a dry run changes nothing; off or without a token, nothing is asked', async () => {
    await cloudflare.syncPublic(cfgOf(NONE + FLAT), new Plan(true));
    expect(fake.tunnels).toEqual([]);
    expect(fake.dns).toEqual([]);
    expect(OUT.changes.map((c) => c.change).join('\n')).toContain('create tunnel agentlab-test-public');
    fake.calls = [];
    await cloudflare.syncPublic(cfgOf(NONE), new Plan(false));
    const cfg = cfgOf(NONE + FLAT);
    cfg.cloudflare.api_token_file = `${tmp}/missing`;
    await cloudflare.syncPublic(cfg, new Plan(false));
    expect(fake.calls).toEqual([]);
    expect(OUT.warnings.join('\n')).toContain('no Cloudflare API token');
  });

  test('apply.publicTunnel warns instead of stopping when Cloudflare refuses', async () => {
    fake.dns = [{ id: 'x', type: 'A', name: '*.example.com', content: '1.2.3.4' }];
    await apply.publicTunnel(cfgOf(NONE + FLAT), new Plan(true));
    expect(OUT.warnings.join('\n')).toContain('public URLs not set up');
  });
});
