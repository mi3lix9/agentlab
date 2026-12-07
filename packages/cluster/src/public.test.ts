import { describe, expect, test } from 'bun:test';
import {
  checkExpose,
  liveRoutes,
  patternProblems,
  PUBLIC_ENTRYPOINT,
  publicEdge,
  publicEdgeText,
  routeHost,
  STRIPPED,
  T3_HOOKS,
  TRAVERSAL,
  wildcards,
  withoutRoute,
  withRoute,
  zoneFor,
  type PublicRoute,
} from './public.ts';
import { exampleCluster } from './testing.ts';

const FLAT = '{name}-{agent}.example.com';
const NESTED = '{name}.{agent}.pub.example.com';

function cluster(hostname = FLAT, enabled = true) {
  const c = exampleCluster();
  return { ...c, public: { enabled, zone: 'example.com', hostname } };
}

type Rec = Record<string, Record<string, Record<string, unknown>>>;
const http = (doc: Record<string, unknown>): Rec['x'] => (doc as Rec)['http'] ?? {};

describe('hostname patterns', () => {
  test('flat and nested patterns are accepted', () => {
    expect(patternProblems(FLAT, 'example.com')).toEqual([]);
    expect(patternProblems(NESTED, 'example.com')).toEqual([]);
    expect(patternProblems('{agent}--{name}.example.com', 'example.com')).toEqual([]);
  });

  test('bad patterns name the problem', () => {
    expect(patternProblems('', 'example.com').join()).toContain('required');
    expect(patternProblems('{name}.example.com', 'example.com').join()).toContain('once each');
    expect(patternProblems('{name}{name}-{agent}.example.com', 'example.com').join()).toContain('once each');
    expect(patternProblems('{agent}.{name}.example.com', 'example.com').join()).toContain('first label');
    expect(patternProblems('{name}x{agent}.example.com', 'example.com').join()).toContain('"-" between');
    expect(patternProblems('{name}-{agent}.other.org', 'example.com').join()).toContain('must end in .example.com');
    expect(patternProblems('{name}-{agent}.Example.com', 'example.com').join()).toContain('lowercase');
    expect(patternProblems('{name}-{agent}', '').join()).toContain('host name under the zone');
  });

  test('the zone defaults to the Cloudflare zone, else the last two labels', () => {
    expect(zoneFor(NESTED, 'example.com')).toBe('example.com');
    expect(zoneFor('{name}-{agent}.example.co', 'other.org')).toBe('example.co');
  });

  test('hosts for both patterns', () => {
    expect(routeHost(FLAT, 'jaicome', 't3')).toBe('t3-jaicome.example.com');
    expect(routeHost(NESTED, 'jaicome', 't3')).toBe('t3.jaicome.pub.example.com');
  });

  test('wildcards: one for a flat pattern, one per agent for a nested one; none when off', () => {
    expect(wildcards(cluster(FLAT))).toEqual(['*.example.com']);
    expect(wildcards(cluster(NESTED))).toEqual([
      '*.adam.pub.example.com',
      '*.sara-side.pub.example.com',
      '*.sara.pub.example.com',
    ]);
    expect(wildcards(cluster(FLAT, false))).toEqual([]);
  });
});

describe('checkExpose', () => {
  const ask = (agent: string, name: string, port: number, routes: PublicRoute[] = [], path?: string, c = cluster()) =>
    checkExpose(c, agent, { name, port, path }, routes, 1);

  test('a valid request gives the agent its own host', () => {
    const got = ask('sara', 'app', 8080);
    expect(got).toEqual({
      ok: true,
      host: 'app-sara.example.com',
      route: { agent: 'sara', name: 'app', port: 8080, path: '', at: 1 },
    });
  });

  test("T3's port is public only for its webhooks", () => {
    const got = ask('sara', 't3', 3773);
    expect(got.ok && got.route.path).toBe(T3_HOOKS);
    expect(ask('sara', 't3', 3773, [], '/').ok).toBe(false);
    expect(ask('sara', 't3', 3773, [], '/api/hooks/github').ok).toBe(true);
  });

  test("the agent's own services and bad ports are refused", () => {
    for (const port of [8790, 6080, 7681, 5900, 9222, 3456, 8792]) {
      const got = ask('sara', 'x', port);
      expect(!got.ok && got.why).toContain('never public');
    }
    for (const port of [0, 65536, 1.5]) expect(ask('sara', 'x', port).ok).toBe(false);
  });

  test('names are DNS-safe and length-limited; flat patterns take no dash', () => {
    for (const name of ['', 'UP', 'a_b', '-a', 'a'.repeat(25), '../x']) expect(ask('sara', name, 8080).ok).toBe(false);
    const dashed = ask('sara', 'my-app', 8080);
    expect(!dashed.ok && dashed.why).toContain('dash');
    expect(ask('sara', 'my-app', 8080, [], undefined, cluster(NESTED)).ok).toBe(true);
  });

  test('paths must be a plain prefix', () => {
    expect(ask('sara', 'x', 8080, [], 'hooks').ok).toBe(false);
    expect(ask('sara', 'x', 8080, [], '/a b').ok).toBe(false);
    expect(ask('sara', 'x', 8080, [], '/webhook').ok).toBe(true);
    for (const bad of ['/api/hooks/../', '/a/./b', '/..', '/a/..'])
      expect(ask('sara', 'x', 8080, [], bad).ok, bad).toBe(false);
    expect(ask('sara', 'x', 8080, [], '/a..b/.well-known').ok).toBe(true);
  });

  test('off, or an unknown agent: refused', () => {
    expect(ask('sara', 'x', 8080, [], undefined, cluster(FLAT, false)).ok).toBe(false);
    expect(ask('nobody', 'x', 8080).ok).toBe(false);
  });

  test("agent A cannot take B's host, and the same name is each agent's own", () => {
    const bs = [{ agent: 'adam', name: 'app', port: 8080, path: '', at: 1 }];
    // with a dashed agent id, a flat pattern still can't make another agent's host: names have no dash
    const mine = ask('sara', 'app', 9000, bs);
    expect(mine.ok && mine.host).toBe('app-sara.example.com');
    // sara-side's x-sara-side.example.com can't be made by sara (name "x-side"): flat names take no dash
    const theirs = [{ agent: 'sara-side', name: 'x', port: 8080, path: '', at: 1 }];
    expect(ask('sara', 'x-side', 8080, theirs).ok).toBe(false);
    // the same host anyway (another pattern) is refused: first come, first served, never taken over
    const loose = cluster('{name}.{agent}.example.com');
    const held = [{ agent: 'adam', name: 'app', port: 8080, path: '', at: 1 }];
    expect(ask('adam', 'app', 9000, held, undefined, loose).ok).toBe(true); // its own: replaced
  });

  test("the cluster's own names are refused", () => {
    const c = { ...cluster('{name}-{agent}.example.com') };
    c.agents = c.agents.map((a) => ({ ...a, pair_host: a.id === 'sara' ? 'app-sara.example.com' : a.pair_host }));
    expect(checkExpose(c, 'sara', { name: 'app', port: 8080 }, []).ok).toBe(false);
  });

  test('an agent has at most 20 routes', () => {
    const routes = Array.from({ length: 20 }, (_, i) => ({
      agent: 'sara',
      name: `r${i}`,
      port: 8000 + i,
      path: '',
      at: i,
    }));
    expect(ask('sara', 'one', 9000, routes).ok).toBe(false);
    expect(ask('sara', 'r3', 9000, routes).ok).toBe(true); // a replacement is no new route
  });

  test('withRoute replaces by agent and name; withoutRoute removes only that agent', () => {
    const a = { agent: 'sara', name: 'app', port: 1, path: '', at: 1 };
    const b = { agent: 'adam', name: 'app', port: 2, path: '', at: 2 };
    const routes = withRoute(withRoute([a], b), { ...a, port: 3 });
    expect(routes.map((r) => [r.agent, r.port])).toEqual([
      ['adam', 2],
      ['sara', 3],
    ]);
    expect(withoutRoute(routes, 'sara', 'app')).toEqual([b]);
  });
});

describe('the edge routes', () => {
  const routes: PublicRoute[] = [
    { agent: 'sara', name: 't3', port: 3773, path: T3_HOOKS, at: 1 },
    { agent: 'adam', name: 'demo', port: 8080, path: '', at: 2 },
    { agent: 'gone', name: 'x', port: 8080, path: '', at: 3 },
    { agent: 'sara', name: 'bad', port: 7681, path: '', at: 4 },
  ];

  test('only on the public entrypoint, gate headers stripped, to the agent itself', () => {
    const doc = http(publicEdge(cluster(), routes));
    expect(Object.keys(doc['routers'] ?? {})).toEqual(['public-sara_t3', 'public-adam_demo']);
    for (const r of Object.values(doc['routers'] ?? {})) {
      expect((r as Record<string, unknown>)['entryPoints']).toEqual([PUBLIC_ENTRYPOINT]);
      expect((r as Record<string, unknown>)['middlewares']).toEqual(['public-strip']);
    }
    expect(doc['routers']?.['public-sara_t3']).toMatchObject({
      rule: `Host(\`t3-sara.example.com\`) && PathPrefix(\`/api/hooks/\`) && !PathRegexp(\`${TRAVERSAL}\`)`,
    });
    expect(doc['routers']?.['public-adam_demo']).toMatchObject({ rule: 'Host(`demo-adam.example.com`)' });
    expect(doc['services']?.['public-adam_demo']).toEqual({
      loadBalancer: { servers: [{ url: 'http://agent-adam:8080' }], passHostHeader: true },
    });
    const strip = doc['middlewares']?.['public-strip'] as { headers: { customRequestHeaders: Record<string, string> } };
    expect(Object.keys(strip.headers.customRequestHeaders)).toEqual(STRIPPED);
  });

  test('a prefix route refuses dot segments and encoded dots, slashes and backslashes (Traefik 3.3 forwards them)', () => {
    const guard = new RegExp(TRAVERSAL.replace('(?i)', ''), 'i');
    for (const bad of [
      '/api/hooks/../../api/x',
      '/api/hooks/./x',
      '/api/hooks/..',
      '/api/hooks/%2e%2e/x',
      '/api/hooks/%2E%2E/x',
      '/api/hooks/..%2fapi',
      '/api/hooks/a%5c..%5cb',
      '/api/hooks/a\\..\\b',
    ])
      expect(guard.test(bad), bad).toBe(true);
    for (const ok of [
      '/api/hooks/abc',
      '/api/hooks/scheduled-task:abc/TOKEN',
      '/api/hooks/a..b',
      '/api/hooks/.well-known/x',
    ])
      expect(guard.test(ok), ok).toBe(false);
  });

  test('nested hosts; off means no routes; the older of a clash wins', () => {
    expect(liveRoutes(cluster(NESTED), routes).map((r) => r.url)).toEqual([
      'https://t3.sara.pub.example.com/api/hooks/',
      'https://demo.adam.pub.example.com',
    ]);
    expect(Object.keys(http(publicEdge(cluster(FLAT, false), routes))['routers'] ?? {})).toEqual([]);
    const clash = [
      { agent: 'sara', name: 'a', port: 1, path: '', at: 5 },
      { agent: 'sara', name: 'a', port: 2, path: '', at: 1 },
    ];
    expect(liveRoutes(cluster(), clash).map((r) => r.route.port)).toEqual([2]);
  });

  test('the file is JSON (so YAML) with a header', () => {
    const text = publicEdgeText(cluster(), routes);
    expect(text.startsWith('# GENERATED')).toBe(true);
    expect(JSON.parse(text.slice(text.indexOf('\n') + 1))).toEqual(publicEdge(cluster(), routes));
  });
});
