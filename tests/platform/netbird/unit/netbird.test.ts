// The NetBird directory (peers and users, as the management API gives them) and who a peer is in agentlab.
import { describe, expect, test } from 'bun:test';
import {
  lastForwarded,
  NetbirdApiError,
  normalizeAddress,
  readDirectory,
  readExposure,
  toDirectory,
  whoIs,
  type Directory,
  type Rules,
} from '@agentlab/platform/netbird';
import { FakeNetbird, TOKEN } from '#tests/support/netbird.ts';

const rules = (over: Partial<Rules> = {}): Rules => ({
  people: new Set(['sara@example.com', 'omar@example.com', 'boss@example.com']),
  admins: new Set(['boss@example.com']),
  pins: {},
  usersGroup: '',
  adminsGroup: '',
  ...over,
});

const peer = (over: Record<string, unknown>) => ({
  id: 'p',
  name: 'laptop',
  ip: '100.64.0.1',
  user_id: 'u-sara',
  connected: true,
  groups: [],
  ...over,
});
const user = (over: Record<string, unknown>) => ({
  id: 'u-sara',
  email: 'sara@example.com',
  name: 'Sara',
  role: 'user',
  status: 'active',
  ...over,
});

function directory(peers: unknown[], users: unknown[]): Directory {
  return toDirectory(peers, users, 0);
}

describe('addresses', () => {
  test('one form per address: IPv4-mapped IPv6 as IPv4, IPv6 lowercase, no brackets or zone, junk is none', () => {
    expect(normalizeAddress(' 100.64.0.1 ')).toBe('100.64.0.1');
    expect(normalizeAddress('::ffff:100.64.0.1')).toBe('100.64.0.1');
    expect(normalizeAddress('[FD00::1]')).toBe('fd00::1');
    expect(normalizeAddress('fe80::1%wt0')).toBe('fe80::1');
    for (const junk of ['', 'box.example.com', '100.64.0.1, 1.2.3.4', '999.1.1.1'])
      expect(normalizeAddress(junk)).toBe('');
  });

  test('the last X-Forwarded-For entry is the one the edge wrote; what the client sent before it is ignored', () => {
    expect(lastForwarded('100.64.0.9')).toBe('100.64.0.9');
    expect(lastForwarded('100.64.0.1, 100.64.0.9')).toBe('100.64.0.9');
    expect(lastForwarded('100.64.0.1, evil')).toBe('');
    expect(lastForwarded(undefined)).toBe('');
    expect(lastForwarded('')).toBe('');
  });
});

describe('the directory', () => {
  test('peers are found by each of their addresses, users by id, emails lowercased', () => {
    const d = directory([peer({ ip: '100.64.0.1', ipv6: 'FD00::1' })], [user({ email: ' Sara@Example.com ' })]);
    expect(d.peers.get('100.64.0.1')?.userId).toBe('u-sara');
    expect(d.peers.get('fd00::1')?.name).toBe('laptop');
    expect(d.users.get('u-sara')?.email).toBe('sara@example.com');
  });

  test('a user is usable only when active, not blocked and not waiting for approval', () => {
    const usable = (over: Record<string, unknown>) => directory([], [user(over)]).users.get('u-sara')?.usable;
    expect(usable({})).toBe(true);
    expect(usable({ is_blocked: true })).toBe(false);
    expect(usable({ pending_approval: true })).toBe(false);
    expect(usable({ status: 'invited' })).toBe(false);
    expect(usable({ status: 'blocked' })).toBe(false);
  });

  test('an answer that is not peers and users is an error, not an empty directory', () => {
    expect(() => toDirectory({ peers: [] }, [], 0)).toThrow();
    expect(() => toDirectory([{ ip: 5 }], [], 0)).toThrow();
    expect(() => toDirectory([], [{ email: 'a@example.com' }], 0)).toThrow(); // a user with no id
  });
});

describe('who a peer is', () => {
  const sara = directory([peer({ ip: '100.64.0.1' })], [user({})]);

  test('the peer’s user, by email, as the listed person', () => {
    expect(whoIs(sara, '100.64.0.1', rules())).toEqual({
      ok: true,
      email: 'sara@example.com',
      userId: 'u-sara',
      admin: false,
      listed: true,
      peer: 'laptop',
    });
  });

  test('an address that is no peer, and a peer without a user, are nobody', () => {
    expect(whoIs(sara, '100.64.9.9', rules())).toMatchObject({ ok: false, why: 'unknown-peer' });
    expect(whoIs(sara, '', rules())).toMatchObject({ ok: false, why: 'unknown-peer' });
    const keyed = directory([peer({ user_id: '' })], [user({})]);
    expect(whoIs(keyed, '100.64.0.1', rules())).toMatchObject({ ok: false, why: 'no-user' });
  });

  test('a user that is gone, a service user, a blocked user, an expired login: refused', () => {
    expect(whoIs(directory([peer({})], []), '100.64.0.1', rules())).toMatchObject({ ok: false, why: 'unknown-user' });
    expect(whoIs(directory([peer({})], [user({ is_service_user: true })]), '100.64.0.1', rules())).toMatchObject({
      ok: false,
      why: 'service-user',
    });
    expect(whoIs(directory([peer({})], [user({ is_blocked: true })]), '100.64.0.1', rules())).toMatchObject({
      ok: false,
      why: 'blocked',
    });
    expect(whoIs(directory([peer({ login_expired: true })], [user({})]), '100.64.0.1', rules())).toMatchObject({
      ok: false,
      why: 'login-expired',
    });
    expect(whoIs(directory([peer({ approval_required: true })], [user({})]), '100.64.0.1', rules())).toMatchObject({
      ok: false,
      why: 'login-expired',
    });
  });

  test('a user with several devices is one person; two users are two people', () => {
    const d = directory(
      [
        peer({ ip: '100.64.0.1', name: 'phone' }),
        peer({ ip: '100.64.0.2', name: 'laptop' }),
        peer({ ip: '100.64.0.3', name: 'omar-pc', user_id: 'u-omar' }),
      ],
      [user({}), user({ id: 'u-omar', email: 'omar@example.com' })],
    );
    const who = (ip: string) => {
      const got = whoIs(d, ip, rules());
      return got.ok ? got.email : got.why;
    };
    expect(['100.64.0.1', '100.64.0.2', '100.64.0.3'].map(who)).toEqual([
      'sara@example.com',
      'sara@example.com',
      'omar@example.com',
    ]);
  });

  test('a pinned id is the person even when the email changed; the old email is no way in', () => {
    const d = directory([peer({})], [user({ email: 'sara.new@example.com' })]);
    expect(whoIs(d, '100.64.0.1', rules())).toMatchObject({ ok: false, why: 'not-set-up' });
    const pinned = rules({ pins: { 'sara@example.com': 'u-sara' } });
    expect(whoIs(d, '100.64.0.1', pinned)).toMatchObject({ ok: true, email: 'sara@example.com', listed: true });
  });

  test('an impostor with a pinned person’s email is refused, never that person', () => {
    const d = directory(
      [peer({ user_id: 'u-evil' })],
      [user({ id: 'u-evil' }), user({ id: 'u-sara', email: 'x@example.com' })],
    );
    const pinned = rules({ pins: { 'sara@example.com': 'u-sara' }, usersGroup: 'everyone' });
    expect(whoIs(d, '100.64.0.1', pinned)).toMatchObject({ ok: false, why: 'email-pinned' });
  });

  test('a user nobody listed gets the not-set-up answer; a group lets them in as themselves with no agent', () => {
    const stranger = directory(
      [peer({ user_id: 'u-x', groups: [{ id: 'g', name: 'agentlab-users' }] })],
      [user({ id: 'u-x', email: 'new@example.com' })],
    );
    expect(whoIs(stranger, '100.64.0.1', rules())).toMatchObject({
      ok: false,
      why: 'not-set-up',
      email: 'new@example.com',
    });
    expect(whoIs(stranger, '100.64.0.1', rules({ usersGroup: 'agentlab-users' }))).toMatchObject({
      ok: true,
      email: 'new@example.com',
      listed: false,
      admin: false,
    });
    expect(whoIs(stranger, '100.64.0.1', rules({ adminsGroup: 'agentlab-users' }))).toMatchObject({
      ok: true,
      admin: true,
    });
  });

  test('admins: the config’s, or a peer in the admins group', () => {
    const boss = directory(
      [peer({ user_id: 'u-boss', groups: [{ id: 'g', name: 'ops' }] })],
      [user({ id: 'u-boss', email: 'boss@example.com' })],
    );
    expect(whoIs(boss, '100.64.0.1', rules())).toMatchObject({ ok: true, admin: true });
    expect(whoIs(sara0(), '100.64.0.1', rules({ adminsGroup: 'ops' }))).toMatchObject({
      ok: true,
      email: 'sara@example.com',
      admin: true,
    });
    expect(whoIs(sara0(), '100.64.0.1', rules({ adminsGroup: 'other' }))).toMatchObject({ ok: true, admin: false });
  });

  function sara0(): Directory {
    return directory([peer({ groups: [{ id: 'g', name: 'ops' }] })], [user({})]);
  }
});

describe('reading the API', () => {
  test('both lists are read with the token, and a failure is a NetbirdApiError that never holds the token', async () => {
    const api = new FakeNetbird();
    api.peers = [{ ip: '100.64.0.1', user: 'u-sara' }];
    api.users = [{ id: 'u-sara', email: 'sara@example.com' }];
    const d = await readDirectory('https://api.example.com/', TOKEN, api.fetch, () => 7);
    expect([d.at, d.peers.size, d.users.size]).toEqual([7, 1, 1]);
    expect(api.calls).toEqual(['/api/peers', '/api/users']);
    api.down = true;
    const down = await readDirectory('https://api.example.com', TOKEN, api.fetch).catch((e: unknown) => e);
    expect(down).toBeInstanceOf(NetbirdApiError);
    expect(String((down as Error).message)).not.toContain(TOKEN);
    api.down = false;
    const refused = await readDirectory('https://api.example.com', 'nbp_wrong', api.fetch).catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 401 });
    expect(String((refused as Error).message)).not.toContain('nbp_wrong');
  });

  test('a policy exposes the machine when it opens every port or comes from the All group', async () => {
    const api = new FakeNetbird();
    const rule = (sources: string[], ports: string[], to = ['srv']) => ({
      enabled: true,
      action: 'accept',
      protocol: 'tcp',
      ports,
      sources: sources.map((name) => ({ id: name, name })),
      destinations: to.map((name) => ({ id: name, name })),
    });
    api.policies = [
      { name: 'wide', enabled: true, rules: [rule(['team'], [])] },
      { name: 'everyone', enabled: true, rules: [rule(['All'], ['80'])] },
      { name: 'fine', enabled: true, rules: [rule(['team'], ['80', '8443'])] },
      { name: 'elsewhere', enabled: true, rules: [rule(['All'], [], ['other'])] },
      { name: 'off', enabled: false, rules: [rule(['All'], [])] },
    ];
    expect(await readExposure('https://api.example.com', TOKEN, ['srv'], api.fetch)).toEqual([
      { policy: 'wide', from: ['team'], ports: 'all ports' },
      { policy: 'everyone', from: ['All'], ports: '80' },
    ]);
  });
});
