// How the T3 desktop reaches its frontend in every access method (t3FrontendAccess): the desktop loads only private
// addresses (a private IP literal or a tailnet/.lan name) and sends no cookies, so each route is one of those.
import { describe, expect, test } from 'bun:test';
import {
  EDGE_IP,
  HUB_WARP_IP,
  hubUrls,
  t3FrontendAccess,
  t3FrontendHub,
  type ClusterJson,
  type T3FrontendAccess,
} from '#packages/platform/src/cluster/index.ts';
import { exampleCluster } from '#packages/platform/src/cluster/testing.ts';

type Settings = Parameters<typeof t3FrontendAccess>[0];

const made = (
  auth: Partial<ClusterJson['auth']>,
  hub: Partial<ClusterJson['hub']> = {},
  nb: Partial<ClusterJson['auth']['netbird']> = {},
): ClusterJson => {
  const c = exampleCluster();
  return {
    ...c,
    auth: { ...c.auth, ...auth, netbird: { ...c.auth.netbird, ...nb } },
    hub: { ...c.hub, t3_frontend_port: 7193, t3_frontend_https_port: 8444, ...hub },
  };
};

const warp = (cloudflare: Partial<ClusterJson['auth']['cloudflare']> = {}, hub: Partial<ClusterJson['hub']> = {}) =>
  made({ cloudflare: { ...exampleCluster().auth.cloudflare, ...cloudflare } }, { t3_frontend_warp: true, ...hub });

const netbird = (address: string, hub: Partial<ClusterJson['hub']> = {}) =>
  made({ mode: 'netbird', ingress: 'netbird' }, hub, { address });

// no route, no address, and a note saying why
function expectOff(access: T3FrontendAccess, note: string): void {
  expect([access.route, access.url]).toEqual(['off', '']);
  expect(access.note).toContain(note);
}

describe('Cloudflare private network (WARP)', () => {
  test('with https: plain http to the edge address on port 80, whatever t3_frontend_https_port is', () => {
    for (const port of [0, 8444, 9001]) {
      const access = t3FrontendAccess(warp({}, { t3_frontend_https_port: port }));
      expect(access).toEqual({ route: 'warp', url: `http://${EDGE_IP}`, note: '' });
    }
  });

  test('is the address the desktop accepts: a private IP literal, never a name, and no port', () => {
    expect(EDGE_IP).toBe('10.207.0.2');
    expect(t3FrontendAccess(warp()).url).toMatch(/^http:\/\/10\.\d+\.\d+\.\d+$/);
  });

  test('the hub the frames load is its own private address; every other mode keeps the hub name', () => {
    expect(HUB_WARP_IP).toBe('10.207.253.2');
    expect(t3FrontendHub(warp())).toBe(`http://${HUB_WARP_IP}`);
    expect(t3FrontendHub(warp({ https: false }))).toBe(hubUrls(warp({ https: false })).full);
    expect(t3FrontendHub(made({ mode: 'tailscale', ingress: 'tailscale' }))).toBe(
      hubUrls(made({ mode: 'tailscale', ingress: 'tailscale' })).full,
    );
    expect(t3FrontendHub(warp({}, { t3_frontend_warp: false }))).toBe(hubUrls(warp()).full);
  });

  test('is opt-in: t3_frontend_https_port alone no longer turns it on, and the flag off says how', () => {
    expectOff(t3FrontendAccess(warp({}, { t3_frontend_warp: false })), 't3_frontend_warp = true');
    expect(t3FrontendAccess(warp({}, { t3_frontend_warp: false, t3_frontend_https_port: 0 })).route).toBe('off');
    expect(t3FrontendAccess(warp({}, { t3_frontend_port: 0 }))).toEqual({ route: 'off', url: '', note: '' });
  });

  test('without https the note says what to use instead', () => {
    const access = t3FrontendAccess(warp({ https: false }));
    expectOff(access, '[auth.cloudflare] https = true');
    expect(access.note).toContain('published ports');
  });
});

describe('Cloudflare public network and tinyauth', () => {
  test.each([
    ['public names', warp({ network: 'public' })],
    ['public names behind the client', warp({ network: 'public', require_warp: true })],
    ['tinyauth', made({ mode: 'tinyauth', ingress: 'public', cloudflare: exampleCluster().auth.cloudflare })],
  ])('%s: no route, and the note names every way that works', (_name, cfg) => {
    const access = t3FrontendAccess(cfg);
    expectOff(access, '');
    for (const way of ['Tailscale', 'NetBird', 'Cloudflare private network (WARP)', 'published ports']) {
      expect(access.note).toContain(way);
    }
  });
});

describe('NetBird ingress', () => {
  test('is given the machine’s NetBird IP, not a name, on the frontend port, as plain http', () => {
    expect(t3FrontendAccess(netbird('100.64.1.5'))).toEqual({
      route: 'edge',
      url: 'http://100.64.1.5:8444',
      note: '',
    });
    expect(t3FrontendAccess(netbird('10.9.8.7', { t3_frontend_https_port: 9001 })).url).toBe('http://10.9.8.7:9001');
  });

  test.each([
    ['empty', ''],
    ['a name', 'peer.netbird.cloud'],
    ['an IPv6 address', 'fd00::1'],
    ['a public address', '8.8.8.8'],
  ])('with %s as its address: no route, and the note says to set it', (_name, address) => {
    expectOff(t3FrontendAccess(netbird(address)), '[auth.netbird] address');
  });

  test('without a port: no route', () => {
    expect(t3FrontendAccess(netbird('100.64.1.5', { t3_frontend_https_port: 0 })).route).toBe('off');
  });
});

describe('Tailscale ingress and published ports are as before', () => {
  const tailscale = made({ mode: 'tailscale', ingress: 'tailscale' });

  test('Tailscale: the tailnet name over https', () => {
    expect(t3FrontendAccess(tailscale)).toEqual({ route: 'edge', url: 'https://agents.example.com:8444', note: '' });
  });

  test('published ports: the hub’s own port, or tailnet https beside it', () => {
    const published: Settings = {
      ...tailscale,
      agents: tailscale.agents.slice(0, 1).map((a) => ({ ...a, publish: { t3: 7111 } })),
      hub: { ...tailscale.hub, publish: 7190, t3_frontend_https_port: 0 },
    };
    expect(t3FrontendAccess(published)).toEqual({
      route: 'published',
      url: 'http://agents.example.com:7193',
      note: '',
    });
    expect(t3FrontendAccess({ ...published, hub: { ...published.hub, t3_frontend_https_port: 7194 } })).toEqual({
      route: 'serve',
      url: 'https://agents.example.com:7194',
      note: '',
    });
  });

  test('no sign-in without published ports: no route, publish the hub', () => {
    expectOff(t3FrontendAccess(made({ mode: 'none', ingress: 'loopback' })), '[hub] publish');
  });
});

describe('never less protected than the hub', () => {
  // the desktop loads only these: a private IP literal, or a name on the tailnet / LAN
  const PRIVATE = /^https?:\/\/((\d+\.\d+\.\d+\.\d+)|[\w-]+\.ts\.net|agents\.example\.com)(:\d+)?$/;
  const MODES: [string, Settings][] = [
    ['Cloudflare private', warp()],
    ['Cloudflare private, http', warp({ https: false })],
    ['Cloudflare public', warp({ network: 'public' })],
    ['Cloudflare public behind the client', warp({ network: 'public', require_warp: true })],
    ['NetBird', netbird('100.64.1.5')],
    ['Tailscale', made({ mode: 'tailscale', ingress: 'tailscale' })],
    ['none', made({ mode: 'none', ingress: 'loopback' })],
  ];

  test.each(MODES)('%s: a route is a private address, and no route means nothing is opened', (_name, cfg) => {
    const access = t3FrontendAccess(cfg);
    if (access.route === 'off') {
      expect(access.url).toBe('');
      return;
    }
    expect(access.url).toMatch(PRIVATE);
    // a plain-http address is only ever one reached inside a tunnel (WARP, NetBird) or the hub's own published port
    if (access.url.startsWith('http://')) expect(['warp', 'edge', 'published']).toContain(access.route);
  });

  test('a public Cloudflare name never gets a route, however the ports are set', () => {
    expect(t3FrontendAccess(warp({ network: 'public' }, { t3_frontend_https_port: 9443 })).route).toBe('off');
  });
});
