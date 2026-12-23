// How the T3 desktop reaches its frontend in each access method: the same exposure as the hub, never less in front of it,
// never a public route. The address, the edge, the compose service, `tailscale serve` and doctor all follow one answer
// (t3FrontendAccess), so each mode is checked end to end.
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { HUB_WARP_IP, t3FrontendAccess, type T3FrontendRoute } from '@agentlab/platform/cluster';
import { Effect } from 'effect';
import { stepVars } from '#agentctl/src/features/setup/utils/install.ts';
import { deploy, render } from '#agentctl/src/features/stacks/index.ts';
import type * as config from '#tests/agentctl/support/config.ts';
import { at, BASE, HTTPS, NETBIRD, ONE, PUBLIC, quiet, resolve } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';

beforeAll(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

const stacks = stacksOver(utilWith());
const coreOf = (cfg: config.Cluster) => Effect.runSync(stacks.render.core(cfg));
const edgeServiceOf = (cfg: config.Cluster) => Effect.runSync(stacks.render.edgeService(cfg));

const TINYAUTH = `${BASE.replace('mode = "cloudflare-access"', 'mode = "tinyauth"')}
[auth.tinyauth]
domain = "login.example.com"
google_client_id_file = "/s/id"
google_client_secret_file = "/s/secret"
`;
const NONE = ONE.replace('mode = "tailscale"', 'mode = "none"');
// one person, the hub and the agent's T3 on published ports
const ports = (text: string): string =>
  text.replace(/\[\[agents\]\]\nid = "omar"\nowner = "sara@example.com"\n/, '') +
  '\n[agents.publish]\nt3 = 7111\n\n[hub]\npublish = 7190\n';

// Cloudflare's private network opts in with t3_frontend_warp, and serves it with private HTTPS on (the old way set the port)
const WARP = `${HTTPS}\n[hub]\nt3_frontend_warp = true\n`;
const WARP_HTTP = `${BASE}\n[hub]\nt3_frontend_warp = true\n`;
const WARP_PORT = `${HTTPS}\n[hub]\nt3_frontend_https_port = 8444\n`;

const MODES: [string, string, T3FrontendRoute][] = [
  ['Cloudflare Access, private network', BASE, 'off'],
  ['Cloudflare Access, private HTTPS', HTTPS, 'off'],
  ['Cloudflare Access, private network over http, t3_frontend_warp set', WARP_HTTP, 'off'],
  ['Cloudflare Access, private HTTPS, t3_frontend_warp set', WARP, 'warp'],
  ['Cloudflare Access, private HTTPS, the old frontend port set', WARP_PORT, 'warp'],
  ['Cloudflare Access, public names', PUBLIC, 'off'],
  ['tinyauth', TINYAUTH, 'off'],
  ['Tailscale ingress', ONE, 'edge'],
  ['Tailscale ingress, hub also published', `${ONE}\n[hub]\npublish = 7190\n`, 'edge'],
  ['Tailscale, published ports', ports(ONE), 'published'],
  ['no sign-in, published ports', ports(NONE), 'published'],
  ['no sign-in, nothing published', NONE, 'off'],
];

describe('each access method', () => {
  test.each(MODES)('%s', (_name, text, route) => {
    const cfg = resolve(text);
    const access = t3FrontendAccess(cfg);
    expect(access.route).toBe(route);
    const [core, edgeCommand] = [coreOf(cfg).services, String(at(edgeServiceOf(cfg), 'command'))];
    const dynamic = render.edge(cfg);
    // a service exists exactly where a route does, and only a published route opens a host port
    expect(Object.keys(core).includes('t3-frontend')).toBe(route !== 'off');
    if (route === 'edge' || route === 'warp') expect(at(core['t3-frontend'], 'ports')).toBeUndefined();
    if (route === 'published') expect(at(core['t3-frontend'], 'ports')).toHaveLength(1);
    // the edge has the frontend's routers only through the edge, and its own entrypoint only for Tailscale and NetBird
    const gated = route === 'edge' || route === 'warp';
    expect(edgeCommand.includes('t3ingress')).toBe(route === 'edge');
    expect(JSON.stringify(dynamic).includes('t3-frontend')).toBe(gated);
    // the address is private, and plain http appears only on a published port (tailnet or LAN) or inside the client's tunnel
    if (route === 'off') expect(access.url).toBe('');
    if (route === 'edge') expect(access.url).toBe(`https://${cfg.domain}:8444`);
    if (route === 'warp') expect(access.url).toBe('http://10.207.0.2');
    if (route === 'published') expect(access.url).toBe(`http://${cfg.domain}:7193`);
    // a mode with no route says why, plainly
    if (route === 'off') expect(access.note).not.toBe('');
  });

  test('an off mode makes no route, however it is configured', () => {
    for (const text of [PUBLIC, TINYAUTH, NONE]) {
      const cfg = resolve(text, { hub__t3_frontend_https_port: 9443 });
      expect(t3FrontendAccess(cfg).route).toBe('off');
      expect(render.tailnetServes(cfg)).toEqual([]);
      expect(Object.keys(coreOf(cfg).services)).not.toContain('t3-frontend');
    }
  });

  test('0 turns it off everywhere', () => {
    for (const [, text] of MODES) {
      const cfg = resolve(text, { hub__t3_frontend_port: 0 });
      expect(t3FrontendAccess(cfg)).toEqual({ route: 'off', url: '', note: '' });
    }
  });
});

describe('the overlay’s reads of the hub (/agentlab/nav, /agentlab/thread)', () => {
  const envOf = (cfg: config.Cluster) => at(coreOf(cfg).services['t3-frontend'], 'environment');

  test.each(MODES.filter(([, , route]) => route !== 'off'))(
    '%s: asked on the footing the hub gives that caller',
    (_name, text, route) => {
      const cfg = resolve(text);
      const service = coreOf(cfg).services['t3-frontend'];
      const networks = Object.keys(at(service, 'networks') as object);
      if (route === 'edge' || route === 'warp') {
        // behind the gate: the hub, by its own name, with the gate's identity (whose proof the hub checks) passed on
        expect(envOf(cfg)).toMatchObject({ T3_FRONTEND_HUB: 'http://hub:8080', T3_FRONTEND_HUB_IDENTITY: 'forward' });
        expect(networks).toEqual(['agentlab-edge']);
      } else {
        // no gate: the caller is the port's one person, so the hub's published listener and no identity passed on
        expect(envOf(cfg)).toMatchObject({
          T3_FRONTEND_HUB: 'http://10.207.254.2:8082',
          T3_FRONTEND_HUB_IDENTITY: 'none',
        });
        expect(networks).toEqual(['agentlab-edge', 'agentlab-hub-published']);
        expect(at(service, 'networks', 'agentlab-edge', 'gw_priority')).toBe(1); // the host port keeps answering on the edge
      }
    },
  );

  test('the published listener is only ever named where the frontend is itself published', () => {
    for (const [name, text, route] of MODES) {
      const env = JSON.stringify(coreOf(resolve(text)).services['t3-frontend'] ?? {});
      expect([name, env.includes('10.207.254.2')]).toEqual([name, route === 'published' || route === 'serve']);
    }
  });
});

describe('through the edge (Tailscale ingress)', () => {
  const cfg = resolve(ONE);
  const dynamic = render.edge(cfg);

  test('has the hub’s sign-in in front of it, on an entrypoint of its own, and nothing public', () => {
    const entry = at(dynamic, 'http', 'routers', 'in-t3-frontend');
    expect(at(entry, 'entryPoints')).toEqual(['t3ingress']);
    // the gate runs after the client's own X-Agentlab-* headers are deleted and the hub's site stamped
    expect(at(entry, 'middlewares')).toEqual(['site-t3-frontend', 'gate', 'to-t3-frontend']);
    expect(at(dynamic, 'http', 'middlewares', 'site-t3-frontend', 'headers', 'customRequestHeaders')).toMatchObject({
      'X-Agentlab-Site': 'hub',
      'X-Agentlab-Target': '',
    });
    expect(at(entry, 'tls')).toBeUndefined();
    const command = at(edgeServiceOf(cfg), 'command') as string[];
    expect(command).toContain('--entrypoints.t3ingress.address=:8091');
    expect(at(edgeServiceOf(cfg), 'ports')).toContain('127.0.0.1:8091:8091'); // loopback: only `tailscale serve` reaches it
    expect(JSON.stringify(at(edgeServiceOf(cfg), 'ports'))).not.toContain('0.0.0.0');
  });

  test('is reached after the gate only: the target is stamped behind it, and only the frontend route reads it', () => {
    const behind = at(dynamic, 'http', 'routers', 't3-frontend');
    expect(at(behind, 'entryPoints')).toEqual(['routed']); // pass 2: the edge itself alone can reach it
    expect(String(at(behind, 'rule'))).toContain('X-Agentlab-Site');
    expect(String(at(behind, 'rule'))).toContain('X-Agentlab-Target');
    expect(at(dynamic, 'http', 'middlewares', 'to-t3-frontend', 'headers', 'customRequestHeaders')).toEqual({
      'X-Agentlab-Target': 't3-frontend',
    });
    // the hub's own route does not ask for it, and the frontend's outranks it
    expect(String(at(dynamic, 'http', 'routers', 'hub', 'rule'))).not.toContain('Target');
    expect(Number(at(behind, 'priority'))).toBeGreaterThan(0);
  });

  test('tailscale serve gives it tailnet HTTPS, on the port the card shows, and nothing else', () => {
    expect(render.tailnetServes(cfg)).toEqual([{ https: 8444, target: 'http://127.0.0.1:8091' }]);
    expect(stepVars(cfg, '/etc/agentlab/cluster.toml')['AGENTLAB_SERVE_EXTRA']).toBe('8444=http://127.0.0.1:8091');
  });

  test('may not take a port the hub or the agents have', () => {
    for (const taken of [443, 8443]) {
      expect(() => resolve(ONE, { hub__t3_frontend_https_port: taken })).toThrow('t3_frontend_https_port');
    }
  });
});

describe('with published ports (no edge)', () => {
  const cfg = resolve(ports(ONE));

  test('is the hub’s own exposure: a host port, plain http, until tailnet HTTPS is asked for', () => {
    expect(t3FrontendAccess(cfg).route).toBe('published');
    expect(render.tailnetServes(cfg)).toEqual([]);
    expect(stepVars(cfg, '/etc/agentlab/cluster.toml')).toMatchObject({ AGENTLAB_SERVE: '', AGENTLAB_SERVE_EXTRA: '' });
    expect(t3FrontendAccess(cfg).note).toBe('');
  });

  test('with an HTTPS port, tailscale serve (tailnet only) gives it and the hub HTTPS, both on published ports', () => {
    const asked = resolve(ports(ONE), { hub__t3_frontend_https_port: 7194 });
    expect(t3FrontendAccess(asked)).toEqual({ route: 'serve', url: `https://${asked.domain}:7194`, note: '' });
    expect(render.tailnetServes(asked)).toEqual([
      { https: 8443, target: `http://${asked.publish_address}:7190` },
      { https: 7194, target: `http://${asked.publish_address}:7193` },
    ]);
    // still no edge route: published ports skip the edge, as the hub's do
    expect(JSON.stringify(render.edge(asked)).includes('t3-frontend')).toBe(false);
    expect(at(coreOf(asked).services['t3-frontend'], 'ports')).toHaveLength(1);
  });

  test('a listening address that is not loopback is what tailscale serve dials', () => {
    const lan = resolve(ports(ONE), { hub__t3_frontend_https_port: 7194, cluster__publish_address: '10.0.0.5' });
    expect(render.tailnetServes(lan).map((s) => s.target)).toEqual(['http://10.0.0.5:7190', 'http://10.0.0.5:7193']);
  });
});

describe('NetBird', () => {
  test('the edge route: its own entrypoint on the NetBird address, plain http, the same gate as the hub', () => {
    const cfg = resolve(NETBIRD);
    // the desktop refuses a NetBird name, so it is given the machine's NetBird address
    expect(t3FrontendAccess(cfg)).toEqual({ route: 'edge', url: 'http://100.64.1.5:8444', note: '' });
    expect(String(at(edgeServiceOf(cfg), 'command'))).toContain('t3ingress');
    expect(at(edgeServiceOf(cfg), 'ports')).toContain('100.64.1.5:8444:8091');
    expect(JSON.stringify(render.edge(cfg))).toContain('t3-frontend');
    expect(at(coreOf(cfg).services['t3-frontend'], 'ports')).toBeUndefined();
    expect(render.tailnetServes(cfg)).toEqual([]);
  });

  test('published ports: the published port is the route, never `tailscale serve`', () => {
    const cfg = resolve(ports(NETBIRD.replace('owner = "omar@example.com"', 'owner = "sara@example.com"')));
    expect(t3FrontendAccess(cfg).route).toBe('published');
    expect(render.tailnetServes(cfg)).toEqual([]);
  });

  test('the host firewall holds the frontend’s port to the NetBird interface with the hub’s and the agents’', () => {
    expect(render.firewall(resolve(NETBIRD))).toContain('tcp dport { 8088, 8090, 8091 } ct state new counter drop');
  });
});

describe('Cloudflare private network (WARP)', () => {
  const cfg = resolve(WARP);
  const dynamic = render.edge(cfg);
  const without = resolve(HTTPS); // the same cluster without the route
  const routers = at(dynamic, 'http', 'routers') as Record<string, { entryPoints: string[]; rule: string }>;

  test('has no entrypoint of its own: both addresses arrive on `ingress`, port 80, where cloudflared dials them', () => {
    const service = edgeServiceOf(cfg);
    expect(at(service, 'command')).toContain('--entrypoints.ingress.address=:80');
    expect(String(at(service, 'command'))).not.toContain('t3ingress');
    expect(at(service, 'ports')).toEqual(at(edgeServiceOf(without), 'ports')); // still no host port
    expect(at(service, 'networks', 'agentlab-edge', 'ipv4_address')).toBe('10.207.0.2');
  });

  test('the hub has its own address: a second fixed address of the edge, on a network only it and cloudflared join', () => {
    expect(at(edgeServiceOf(cfg), 'networks', 'agentlab-edge-hub', 'ipv4_address')).toBe(HUB_WARP_IP);
    expect(Object.keys(at(coreOf(cfg).services['cloudflared'], 'networks') as object)).toEqual([
      'agentlab-edge',
      'agentlab-edge-hub',
    ]);
    // nothing else is on it, and it is created like the other cluster networks, inside the range agents may never reach
    for (const [name, service] of Object.entries(coreOf(cfg).services)) {
      const on = Object.keys(at(service, 'networks') ?? {}).includes('agentlab-edge-hub');
      expect([name, on]).toEqual([name, name === 'edge' || name === 'cloudflared']);
    }
    expect(Object.keys(coreOf(cfg).networks ?? {})).toContain('agentlab-edge-hub');
    expect(deploy.networks(cfg)).toContainEqual(['agentlab-edge-hub', 'al-edge-hub', '10.207.253.0/24']);
    expect(deploy.networks(without).some(([name]) => name === 'agentlab-edge-hub')).toBe(false);
    expect(render.firewall(cfg)).toContain('ip saddr @agents ip daddr 10.207.0.0/16 ct state new counter drop');
  });

  test('two routers on `ingress`, one per address and each only for its exact Host, through the gate as the hub’s site', () => {
    const frontend = routers['in-t3-frontend'];
    const hub = routers['in-hub-warp'];
    expect([frontend?.entryPoints, frontend?.rule]).toEqual([['ingress'], 'Host(`10.207.0.2`)']);
    expect([hub?.entryPoints, hub?.rule]).toEqual([['ingress'], `Host(\`${HUB_WARP_IP}\`)`]);
    expect(at(routers['in-t3-frontend'], 'middlewares')).toEqual(['site-t3-frontend', 'gate', 'to-t3-frontend']);
    expect(at(routers['in-hub-warp'], 'middlewares')).toEqual(['site-hub', 'gate']);
    expect(at(routers['in-hub-warp'], 'tls')).toBeUndefined();
    expect(at(routers['in-t3-frontend'], 'tls')).toBeUndefined();
    for (const site of ['site-t3-frontend', 'site-hub']) {
      expect(at(dynamic, 'http', 'middlewares', site, 'headers', 'customRequestHeaders')).toMatchObject({
        'X-Agentlab-Site': 'hub',
        'X-Agentlab-Target': '',
      });
    }
    // no other router on `ingress` could match either address: they all name hosts, none a path alone
    for (const [name, r] of Object.entries(routers)) {
      if (name === 'in-t3-frontend' || name === 'in-hub-warp' || !r.entryPoints.includes('ingress')) continue;
      expect([name, /^Host\(`[^`]+`\)$/.test(r.rule), r.rule.includes('10.207.')]).toEqual([name, true, false]);
    }
    const behind = routers['t3-frontend'];
    expect(behind?.entryPoints).toEqual(['routed']);
    expect(String(behind?.rule)).toContain('X-Agentlab-Target');
  });

  test('stay plain http routers on `ingress` with private HTTPS on, beside the https ones of the names', () => {
    expect(routers['in-hub']?.entryPoints).toEqual(['websecure']);
    expect(routers['in-hub-http']?.entryPoints).toEqual(['ingress']);
    expect(routers['in-t3-frontend']?.entryPoints).toEqual(['ingress']);
    expect(routers['in-hub-warp']?.entryPoints).toEqual(['ingress']);
  });

  test('has exactly the hub’s sign-in in front of it, and the hub site behind the hub’s address', () => {
    const signIn = (name: string) =>
      (at(routers, name, 'middlewares') as string[]).filter((m) => !m.startsWith('site-') && !m.startsWith('to-'));
    expect(signIn('in-t3-frontend')).toEqual(signIn('in-hub'));
    expect(signIn('in-hub-warp')).toEqual(signIn('in-hub'));
    expect(String(at(routers, 'hub', 'rule'))).toContain('X-Agentlab-Site');
  });

  test('is a service on the edge network only, with the gate’s identity passed to the hub', () => {
    const service = coreOf(cfg).services['t3-frontend'];
    expect(at(service, 'ports')).toBeUndefined();
    expect(Object.keys(at(service, 'networks') as object)).toEqual(['agentlab-edge']);
  });

  test('changes nothing else: the host firewall, tailscale serve, the names cloudflared dials, the other routers', () => {
    expect(render.firewall(cfg)).toBe(render.firewall(without));
    expect(render.tailnetServes(cfg)).toEqual([]);
    expect(stepVars(cfg, '/etc/agentlab/cluster.toml')).toEqual(stepVars(without, '/etc/agentlab/cluster.toml'));
    expect(at(coreOf(cfg).services['cloudflared'], 'extra_hosts')).toEqual(
      at(coreOf(without).services['cloudflared'], 'extra_hosts'),
    );
    const others = (r: object) =>
      Object.fromEntries(
        Object.entries(r).filter(([name]) => !['in-t3-frontend', 'in-hub-warp', 't3-frontend'].includes(name)),
      );
    expect(others(routers)).toEqual(others(at(render.edge(without), 'http', 'routers') as object));
  });

  test('without the route nothing is added to the edge, its networks or its compose', () => {
    expect(String(at(edgeServiceOf(without), 'command'))).not.toContain('t3ingress');
    expect(JSON.stringify(render.edge(without))).not.toContain('t3-frontend');
    expect(JSON.stringify(render.edge(without))).not.toContain(HUB_WARP_IP);
    expect(JSON.stringify(coreOf(without))).not.toContain('agentlab-edge-hub');
    expect(Object.keys(coreOf(without).services)).not.toContain('t3-frontend');
    const http = resolve(WARP_HTTP); // the flag without https: no route, nothing rendered
    expect(JSON.stringify(render.edge(http))).toBe(JSON.stringify(render.edge(resolve(BASE))));
  });

  test('t3_frontend_https_port is not used by it: the old way renders the same, whatever the port', () => {
    expect(JSON.stringify(render.edge(resolve(WARP_PORT)))).toBe(JSON.stringify(dynamic));
    expect(JSON.stringify(render.edge(resolve(WARP, { hub__t3_frontend_https_port: 9001 })))).toBe(
      JSON.stringify(dynamic),
    );
  });
});

describe('what the change leaves as it was', () => {
  const tailscale = resolve(ONE);
  const published = resolve(ports(ONE));

  test('Tailscale ingress: the loopback entrypoint, `tailscale serve`, the hub’s sign-in', () => {
    expect(at(edgeServiceOf(tailscale), 'ports')).toEqual([
      '127.0.0.1:8088:8088',
      '127.0.0.1:8090:8090',
      '127.0.0.1:8091:8091',
    ]);
    expect(at(edgeServiceOf(tailscale), 'command')).toContain('--entrypoints.t3ingress.address=:8091');
    expect(at(coreOf(tailscale).services['t3-frontend'], 'ports')).toBeUndefined();
    expect(at(render.edge(tailscale), 'http', 'routers', 'in-t3-frontend')).toEqual({
      entryPoints: ['t3ingress'],
      rule: 'PathPrefix(`/`)',
      service: 'pass2',
      middlewares: ['site-t3-frontend', 'gate', 'to-t3-frontend'],
    });
    expect(render.tailnetServes(tailscale)).toEqual([{ https: 8444, target: 'http://127.0.0.1:8091' }]);
  });

  test('published ports: a host port of its own, no edge entrypoint, no route through the gate', () => {
    expect(at(coreOf(published).services['t3-frontend'], 'ports')).toEqual(['127.0.0.1:7193:8080']);
    expect(String(at(edgeServiceOf(published), 'command'))).not.toContain('t3ingress');
    expect(JSON.stringify(render.edge(published))).not.toContain('t3-frontend');
  });
});
