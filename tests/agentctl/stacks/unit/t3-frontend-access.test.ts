// How the T3 desktop reaches its frontend in each access method: the same exposure as the hub, never less in front of it,
// never a public route. The address, the edge, the compose service, `tailscale serve` and doctor all follow one answer
// (t3FrontendAccess), so each mode is checked end to end.
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { t3FrontendAccess, type T3FrontendRoute } from '@agentlab/platform/cluster';
import { Effect } from 'effect';
import { stepVars } from '#agentctl/src/features/setup/utils/install.ts';
import { render } from '#agentctl/src/features/stacks/index.ts';
import type * as config from '#tests/agentctl/support/config.ts';
import { at, BASE, NETBIRD, ONE, PUBLIC, quiet, resolve } from '#tests/agentctl/support/helpers.ts';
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

const MODES: [string, string, T3FrontendRoute][] = [
  ['Cloudflare Access, private network', BASE, 'off'],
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
    if (route === 'edge') expect(at(core['t3-frontend'], 'ports')).toBeUndefined();
    if (route === 'published') expect(at(core['t3-frontend'], 'ports')).toHaveLength(1);
    // the edge has the frontend's entrypoint and routers only for the edge route
    expect(edgeCommand.includes('t3ingress')).toBe(route === 'edge');
    expect(JSON.stringify(dynamic).includes('t3-frontend')).toBe(route === 'edge');
    // the address is private, and plain http appears only on a published port (tailnet or LAN)
    if (route === 'off') expect(access.url).toBe('');
    if (route === 'edge') expect(access.url).toBe(`https://${cfg.domain}:8444`);
    if (route === 'published') expect(access.url).toBe(`http://${cfg.domain}:7193`);
    // a mode with no route says why, plainly
    if (route === 'off') expect(access.note).not.toBe('');
  });

  test('an off mode makes no route, however it is configured', () => {
    for (const text of [BASE, PUBLIC, TINYAUTH, NONE]) {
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
      if (route === 'edge') {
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
    expect(t3FrontendAccess(cfg)).toEqual({ route: 'edge', url: 'http://agents.example.com:8444', note: '' });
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
});
