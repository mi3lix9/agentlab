// A fake NetBird management API: peers and users the test edits, answered the way the real one answers (a token in
// `Authorization: Token ...`), with the calls it saw and a switch to take it down. No network, no netbird program.
import type { Fetcher } from '@agentlab/platform/netbird';

export const TOKEN = 'nbp_test_token_value';

export interface FakePeer {
  ip: string;
  user?: string; // the owner's user id; none: a setup key enrolled it
  groups?: string[];
  name?: string;
  expired?: boolean;
}

export interface FakeUser {
  id: string;
  email: string;
  blocked?: boolean;
  service?: boolean;
  status?: string;
}

export class FakeNetbird {
  peers: FakePeer[] = [];
  users: FakeUser[] = [];
  policies: unknown[] = [];
  down = false;
  readonly calls: string[] = [];
  now = 1_700_000_000_000; // the clock the gate's cache reads, in ms

  readonly fetch: Fetcher = (url, init) => {
    const path = new URL(url).pathname;
    this.calls.push(path);
    if (this.down) return Promise.reject(new TypeError(`connect failed ${init.headers['Authorization'] ?? ''}`));
    if (init.headers['Authorization'] !== `Token ${TOKEN}`) return Promise.resolve(new Response('no', { status: 401 }));
    if (path === '/api/peers') {
      return Promise.resolve(
        Response.json(
          this.peers.map((p, i) => ({
            id: `peer-${i}`,
            name: p.name ?? `device-${i}`,
            ip: p.ip,
            user_id: p.user ?? '',
            connected: true,
            login_expired: p.expired ?? false,
            groups: (p.groups ?? []).map((name) => ({ id: `g-${name}`, name })),
          })),
        ),
      );
    }
    if (path === '/api/users') {
      return Promise.resolve(
        Response.json(
          this.users.map((u) => ({
            id: u.id,
            email: u.email,
            name: u.email.split('@')[0],
            role: 'user',
            status: u.status ?? 'active',
            is_blocked: u.blocked ?? false,
            is_service_user: u.service ?? false,
            pending_approval: false,
          })),
        ),
      );
    }
    if (path === '/api/policies') return Promise.resolve(Response.json(this.policies));
    return Promise.resolve(new Response('not found', { status: 404 }));
  };

  // How many times the directory (peers and users) was read.
  reads(): number {
    return this.calls.filter((c) => c === '/api/peers').length;
  }
}
