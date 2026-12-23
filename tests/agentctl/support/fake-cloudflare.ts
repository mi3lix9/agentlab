// A Cloudflare account in memory, answering the API the way agentctl's calls see it (ported from test_cli.py's
// FakeCloudflare). Install it with spyOn(globalThis, 'fetch').mockImplementation(fake.fetch).
import { API } from '#agentctl/src/features/network/utils/types.ts';

type Json = Record<string, unknown>;

// A refusal: the HTTP status and Cloudflare's `errors`.
class Refused extends Error {
  readonly status: number;
  readonly errors: unknown;

  constructor(status: number, errors: unknown) {
    super(`HTTP ${status}`);
    this.status = status;
    this.errors = errors;
  }
}

const copy = <T>(v: T): T => structuredClone(v);
const lastPart = (path: string): string => path.split('/').at(-1) ?? '';

export class FakeCloudflare {
  tunnels: Json[] = [];
  configs: Record<string, Json> = {};
  dns: Json[] = [];
  policies: Json[] = [];
  apps: Json[] = [];
  routes: Json[] = [];
  posture: Json[] = [];
  settings: Json = { gateway_proxy_enabled: true, gateway_udp_proxy_enabled: true };
  idps: Json[] = [
    { id: 'g1', type: 'google-apps', name: 'Google Workspace' },
    { id: 'o1', type: 'onetimepin', name: 'One-time PIN' },
  ];
  writes: [string, string][] = [];
  // the account's device enrollment app (kept apart from apps)
  enroll: Json = { id: 'enroll', type: 'warp', name: 'Warp Login App', policies: [{ id: 'db', precedence: 1 }] };
  token: 'user' | 'account' | 'bad' = 'user'; // they verify at different paths
  denied = new Set<string>(); // path fragments this token can't reach (403)
  deniedWrites = new Set<string>(); // path fragments it may read but not change
  org: Json = { auth_domain: 'example.cloudflareaccess.com', warp_auth_session_duration: '24h' };
  refuseAppFlag = false; // the per-app client sign-in flag is refused with 12130
  ownGroups: string[] | null = null; // the token's permission group names, when it may read itself
  calls: [string, string][] = [];
  ipRoutes: Json[] = []; // private IP routes on tunnels (teamnet)
  // device profiles: the default one in Exclude mode, as a new account has it
  profile: Json = { default: true, exclude: [{ address: '10.0.0.0/8' }] };
  profiles: Json[] = [];
  gateway: Json[] = []; // Gateway rules
  lists: Record<string, string[]> = {}; // Gateway list id -> items
  groups: Record<string, Json> = {}; // Access group id -> group

  readonly fetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const full = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Json) : undefined;
    try {
      const result = this.call(method, full.slice(API.length), body);
      return Promise.resolve(Response.json({ success: true, result: result ?? null }));
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return Promise.resolve(Response.json({ success: false, errors: error.errors }, { status: error.status }));
    }
  };

  call(method: string, fullPath: string, body?: Json): unknown {
    this.calls.push([method, fullPath]);
    if (method !== 'GET') this.writes.push([method, fullPath]);
    const has = (set: Set<string>): boolean => [...set].some((d) => fullPath.includes(d));
    if (has(this.denied) || (method !== 'GET' && has(this.deniedWrites))) throw new Refused(403, [{ code: 10000 }]);
    if (fullPath.endsWith('/tokens/verify')) {
      if (this.token === 'bad' || (this.token === 'user') !== fullPath.startsWith('/user/')) throw new Refused(401, []);
      return { status: 'active', id: 'tok1' };
    }
    if (fullPath.endsWith('/tokens/tok1')) {
      if (this.ownGroups === null) throw new Refused(403, []);
      return { policies: [{ permission_groups: this.ownGroups.map((name) => ({ name })) }] };
    }
    const appWrite = fullPath.includes('/access/apps') && (method === 'POST' || method === 'PUT');
    if (
      appWrite &&
      body?.['allow_authenticate_via_warp'] &&
      (!this.org['warp_auth_session_duration'] || this.refuseAppFlag)
    ) {
      throw new Refused(400, [
        {
          code: 12130,
          message:
            'allow_authenticate_via_warp cannot be set until a Cloudflare One Client Authentication session duration is set',
        },
      ]);
    }
    if (appWrite && body?.['domain']) {
      const destinations = (body['destinations'] ?? []) as Json[];
      const pub = destinations.filter((d) => d['type'] === 'public').map((d) => d['uri'] as string);
      if (!pub.includes(body['domain'] as string)) {
        throw new Refused(400, [
          { code: 12130, message: 'access.api.error.invalid_request: domain not included in destinations' },
        ]);
      }
    }
    const [path = '', query = ''] = fullPath.split('?');
    const params = Object.fromEntries(
      query
        .split('&')
        .filter((p) => p.includes('='))
        .map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]),
    );
    const b = body ?? {};
    if (path.endsWith('/cfd_tunnel') && method === 'GET') {
      return this.tunnels.filter((t) => !('name' in params) || t['name'] === params['name']);
    }
    if (path.endsWith('/cfd_tunnel') && method === 'POST') {
      this.tunnels.push({ id: `t${this.tunnels.length + 1}`, name: b['name'] });
      return this.tunnels.at(-1);
    }
    if (path.endsWith('/configurations')) {
      const tid = path.split('/').at(-2) ?? '';
      if (method === 'PUT') this.configs[tid] = b;
      return this.configs[tid] ?? null;
    }
    if (path.endsWith('/token')) return 'tunnel-token';
    if (path === '/zones') return [{ id: 'z1' }];
    if (path.endsWith('/dns_records') && method === 'GET') {
      return this.dns.filter((r) => !('name' in params) || r['name'] === params['name']);
    }
    if (path.endsWith('/dns_records') && method === 'POST') {
      this.dns.push({ ...b, id: `d${this.dns.length}` });
      return this.dns.at(-1);
    }
    if (path.includes('/dns_records/') && method === 'DELETE') {
      this.dns = this.dns.filter((r) => r['id'] !== lastPart(path));
      return {};
    }
    if (path.endsWith('/zerotrust/routes/hostname')) {
      if (method === 'POST') {
        this.routes.push({ ...b, id: `r${this.routes.length + 1}` });
        return this.routes.at(-1);
      }
      return copy(this.routes);
    }
    if (path.includes('/zerotrust/routes/hostname/') && method === 'DELETE') {
      this.routes = this.routes.filter((r) => r['id'] !== lastPart(path));
      return {};
    }
    if (path.endsWith('/devices/posture')) {
      if (method === 'POST') {
        this.posture.push({ ...b, id: `pc${this.posture.length + 1}` });
        return this.posture.at(-1);
      }
      return copy(this.posture);
    }
    if (path.endsWith('/devices/policy')) return copy(this.profile);
    if (path.endsWith('/devices/policies')) {
      return copy([{ ...this.profile, policy_id: 'def', name: 'Default' }, ...this.profiles]);
    }
    if (path.endsWith('/devices/policy/include') && method === 'PUT') {
      this.profile = { ...this.profile, include: body };
      return body;
    }
    if (path.includes('/devices/policy/') && path.endsWith('/include') && method === 'PUT') {
      const pid = path.split('/').at(-2);
      this.profiles = this.profiles.map((p) => (p['policy_id'] === pid ? { ...p, include: body } : p));
      return body;
    }
    if (path.endsWith('/teamnet/routes')) {
      if (method === 'POST') {
        this.ipRoutes.push({ ...b, id: `ip${this.ipRoutes.length + 1}` });
        return this.ipRoutes.at(-1);
      }
      return copy(this.ipRoutes);
    }
    if (path.includes('/teamnet/routes/') && method === 'DELETE') {
      this.ipRoutes = this.ipRoutes.filter((r) => r['id'] !== lastPart(path));
      return {};
    }
    if (path.endsWith('/devices/settings')) {
      if (method === 'PATCH') Object.assign(this.settings, b);
      return this.settings;
    }
    if (path.includes('/access/apps/') && method === 'DELETE') {
      this.apps = this.apps.filter((a) => a['id'] !== lastPart(path));
      return {};
    }
    if (path.includes('/access/policies/') && method === 'DELETE') {
      this.policies = this.policies.filter((p) => p['id'] !== lastPart(path));
      return {};
    }
    if (path.endsWith('/identity_providers')) return this.idps;
    if (path.endsWith('/access/policies')) {
      if (method === 'POST') {
        this.policies.push({ ...b, id: `p${this.policies.length + 1}` });
        return this.policies.at(-1);
      }
      return copy(this.policies);
    }
    if (path.includes('/access/policies/') && method === 'PUT') {
      const pid = lastPart(path);
      this.policies = this.policies.map((p) => (p['id'] === pid ? { ...b, id: pid } : p));
      return {};
    }
    if (path.endsWith('/access/apps')) {
      if (method === 'POST') {
        const n = this.apps.length + 1;
        const made: Json = { ...copy(b), id: `a${n}`, aud: `aud${n}` };
        if (b['type'] === 'saas') {
          made['saas_app'] = { ...(b['saas_app'] as Json), client_id: `cid${n}`, client_secret: `secret${n}` };
        }
        this.apps.push(made);
        return copy(made);
      }
      const listed = copy([...this.apps, this.enroll]);
      for (const a of listed) delete (a['saas_app'] as Json | undefined)?.['client_secret'];
      return listed;
    }
    if (path.endsWith('/access/apps/enroll') && method === 'PUT') {
      this.enroll = { ...b, id: 'enroll' };
      return this.enroll;
    }
    if (path.includes('/access/apps/') && method === 'PUT') {
      const app = this.apps.find((a) => a['id'] === lastPart(path));
      if (!app) throw new Error(`no app ${path}`);
      const kept = Object.fromEntries(['id', 'aud'].filter((k) => k in app).map((k) => [k, app[k]]));
      for (const k of Object.keys(app)) delete app[k];
      Object.assign(app, b, kept);
      return app;
    }
    if (path.endsWith('/access/organizations')) {
      if (method === 'PUT') this.org = { ...b };
      return { ...this.org };
    }
    if (path.endsWith('/gateway/rules')) {
      if (method === 'POST') {
        if (this.gateway.some((r) => r['precedence'] === b['precedence'])) throw new Refused(400, 'precedence in use');
        this.gateway.push({ ...copy(b), id: `g${this.writes.length}` });
        return this.gateway.at(-1);
      }
      return copy(this.gateway);
    }
    if (path.includes('/gateway/rules/')) {
      const rid = lastPart(path);
      if (method === 'DELETE') this.gateway = this.gateway.filter((r) => r['id'] !== rid);
      else if (method === 'PUT')
        this.gateway = this.gateway.map((r) => (r['id'] === rid ? { ...copy(b), id: rid } : r));
      return {};
    }
    if (path.includes('/gateway/lists/') && path.endsWith('/items')) {
      return (this.lists[path.split('/').at(-2) ?? ''] ?? []).map((value) => ({ value }));
    }
    if (path.includes('/access/groups/')) return copy(this.groups[lastPart(path)]);
    throw new Error(`unexpected ${method} ${fullPath}`);
  }
}
