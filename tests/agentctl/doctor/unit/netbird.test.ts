// NetBird in agentctl: what doctor checks (daemon, this machine's peer, the API token, who each person is, policies that
// expose the hub), what setup asks to be saved, and the gate's own copy of the token. NetBird's API and program are fakes.
import { afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readDirectory, readExposure } from '@agentlab/platform/netbird';
import { Plan } from '#agentctl/src/core/util.ts';
import { known, SecretsService } from '#agentctl/src/features/secrets/index.ts';
import { SetupConfigService } from '#agentctl/src/features/setup/config.service.ts';
import { Checks, type Check } from '#agentctl/src/features/stacks/index.ts';
import { statusOf } from '#agentctl/src/features/doctor/utils/netbird.ts';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { byId, NETBIRD, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';
import { FakeNetbird, TOKEN } from '#tests/support/netbird.ts';

const MINE = '100.64.1.5';
const STATUS = JSON.stringify({
  daemonVersion: '0.70.0',
  netbirdIp: `${MINE}/16`,
  fqdn: 'agents.example.com',
  management: { connected: true, url: 'https://api.netbird.io' },
});

let tmp: string;
let done: () => void;
let api: FakeNetbird;

beforeAll(() => {
  quiet();
});

beforeEach(() => {
  [tmp, done] = tempDir();
  mkdirSync(`${tmp}/secrets`);
  api = new FakeNetbird();
  api.users = [
    { id: 'u-sara', email: 'sara@example.com' },
    { id: 'u-omar', email: 'omar@example.com' },
    { id: 'u-boss', email: 'boss@example.com' },
  ];
  api.peers = [
    { ip: MINE, groups: ['agentlab-server'], name: 'agents' },
    { ip: '100.64.2.1', user: 'u-sara', groups: ['agentlab-users'] },
  ];
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

const cluster = (extra: Record<string, unknown> = {}) =>
  resolve(NETBIRD, { cluster__data: tmp, auth__netbird: { address: MINE, users_group: 'agentlab-users', ...extra } });

interface Host {
  status?: string | null; // `netbird status --json`; null: no netbird program at all
  token?: string | null;
  gateCopy?: string;
  listening?: boolean;
}

// doctor's access checks over a host with this NetBird status and this fake management API
async function checked(host: Host = {}, cfg = cluster()): Promise<Record<string, Check>> {
  if (host.token !== null) writeFileSync(`${tmp}/secrets/netbird-token`, host.token ?? TOKEN);
  if (host.gateCopy !== undefined) {
    mkdirSync(`${tmp}/secrets/gate`, { recursive: true });
    writeFileSync(`${tmp}/secrets/gate/netbird-token`, host.gateCopy);
  }
  const status = host.status === undefined ? STATUS : host.status;
  const c = new Checks();
  const { network } = doctorWith({
    util: {
      run: fakeRun((cmd) => (cmd[1] === 'status' ? (status === null ? [1, ''] : [0, status]) : [0, ''])),
      isRoot: Effect.succeed(true),
    },
    probe: {
      netbirdCli: Effect.succeed(status === null ? null : 'netbird'),
      listening: () => Effect.succeed(host.listening ?? true),
      netbirdDirectory: (url, token) =>
        Effect.tryPromise({
          try: () => readDirectory(url, token, api.fetch, () => api.now),
          catch: (error) => (error as Error).message,
        }),
      netbirdExposure: (url, token, groups) =>
        Effect.tryPromise({
          try: () => readExposure(url, token, groups, api.fetch),
          catch: (error) => (error as Error).message,
        }),
    },
  });
  await Effect.runPromise(network.access(cfg, c));
  return byId(c.items);
}

const policy = (name: string, from: string[], ports: string[], to = ['agentlab-server'], enabled = true) => ({
  name,
  enabled,
  rules: [
    {
      enabled: true,
      action: 'accept',
      protocol: 'tcp',
      ports,
      sources: from.map((n) => ({ id: n, name: n })),
      destinations: to.map((n) => ({ id: n, name: n })),
    },
  ],
});

describe('doctor: NetBird', () => {
  test('a healthy setup passes every check', async () => {
    api.policies = [policy('agentlab', ['agentlab-users'], ['80', '8443', '8444'])];
    const got = await checked();
    for (const id of [
      'netbird-daemon',
      'netbird-peer',
      'netbird-address',
      'netbird-name',
      'netbird-edge',
      'netbird-token-saved',
      'netbird-api',
      'netbird-policy',
      'netbird-users_group',
    ]) {
      expect([id, got[id]?.ok]).toEqual([id, true]);
    }
    expect(got['netbird-api']?.message).toContain('NetBird API token works');
  });

  test('no NetBird program or a daemon that does not answer', async () => {
    const none = await checked({ status: null });
    expect([none['netbird-daemon']?.ok, none['netbird-peer']?.ok]).toEqual([false, false]);
    expect(none['netbird-daemon']?.severity).toBe('error');
    expect(none['netbird-daemon']?.fix).toContain('netbird up');
    expect((await checked({ status: '' }))['netbird-daemon']?.ok).toBe(false);
  });

  test('a peer that is not connected, or at another address, or named otherwise', async () => {
    const offline = JSON.stringify({ ...JSON.parse(STATUS), management: { connected: false } });
    expect((await checked({ status: offline }))['netbird-peer']?.ok).toBe(false);
    const moved = JSON.stringify({ ...JSON.parse(STATUS), netbirdIp: '100.64.9.9/16' });
    const got = await checked({ status: moved });
    expect(got['netbird-address']?.ok).toBe(false);
    expect(got['netbird-address']?.fix).toContain('100.64.9.9');
    const renamed = JSON.stringify({ ...JSON.parse(STATUS), fqdn: 'other.netbird.cloud' });
    expect((await checked({ status: renamed }))['netbird-name']?.severity).toBe('warning');
    expect((await checked({ listening: false }))['netbird-edge']?.ok).toBe(false);
  });

  test('no token saved says how to make one, and the token is never in a message', async () => {
    const got = await checked({ token: null });
    expect(got['netbird-token-saved']?.ok).toBe(false);
    expect(got['netbird-token-saved']?.fix).toContain('Auditor');
    expect(got['netbird-token-saved']?.fix).toContain('agentctl secret set netbird-token');
    expect(got['netbird-api']).toBeUndefined();
    expect(JSON.stringify(await checked())).not.toContain(TOKEN);
  });

  test('the gate has to hold the same token', async () => {
    expect((await checked({ gateCopy: TOKEN }))['netbird-token-gate']?.ok).toBe(true);
    expect((await checked({ gateCopy: 'old' }))['netbird-token-gate']?.ok).toBe(false);
    expect((await checked())['netbird-token-gate']?.ok).toBe(false);
  });

  test('a token that does not work, or an API that is down, fails the API check with the reason', async () => {
    const wrong = await checked({ token: 'nbp_wrong' });
    expect(wrong['netbird-api']?.ok).toBe(false);
    expect(wrong['netbird-api']?.message).toContain('https://api.netbird.io');
    expect(JSON.stringify(wrong)).not.toContain('nbp_wrong');
    api.down = true;
    expect((await checked())['netbird-api']?.ok).toBe(false);
  });

  test('each listed person is checked: pinned, matched by email only, missing, or the wrong user', async () => {
    const cfg = cluster({ users: { 'sara@example.com': 'u-sara', 'omar@example.com': 'u-gone' } });
    const got = await checked({}, cfg);
    expect(got['netbird-user-sara@example.com']?.ok).toBe(true);
    expect(got['netbird-user-omar@example.com']?.message).toContain('u-gone is gone');
    const byEmail = got['netbird-user-boss@example.com'];
    expect([byEmail?.ok, byEmail?.severity]).toEqual([false, 'warning']);
    expect(byEmail?.fix).toContain('"boss@example.com" = "u-boss"');
    api.users = api.users.filter((u) => u.id !== 'u-boss');
    expect((await checked({}, cfg))['netbird-user-boss@example.com']?.message).toContain(
      'no NetBird user has this email',
    );
    api.users.push({ id: 'u-boss', email: 'boss@example.com', blocked: true });
    expect(
      (await checked({}, cluster({ users: { 'boss@example.com': 'u-boss' } })))['netbird-user-boss@example.com']?.ok,
    ).toBe(false);
  });

  test('a group with no peers in it is a warning', async () => {
    const got = await checked({}, cluster({ users_group: 'agentlab-typo', admins_group: 'agentlab-users' }));
    expect([got['netbird-users_group']?.ok, got['netbird-users_group']?.severity]).toEqual([false, 'warning']);
    expect(got['netbird-admins_group']?.ok).toBe(true);
  });

  test('a policy that exposes the hub wider than meant is warned about, one that does not is not', async () => {
    api.policies = [
      policy('Default', ['All'], []),
      policy('everything', ['agentlab-users'], []),
      policy('named', ['agentlab-users'], ['80', '8443']),
      policy('elsewhere', ['All'], [], ['other-group']),
      policy('off', ['All'], [], ['agentlab-server'], false),
    ];
    const got = await checked();
    expect(got['netbird-policy']).toBeUndefined();
    expect(got['netbird-policy-0']?.message).toContain('"Default" lets All reach this machine on all ports');
    expect(got['netbird-policy-1']?.message).toContain(
      '"everything" lets agentlab-users reach this machine on all ports',
    );
    expect(got['netbird-policy-2']).toBeUndefined();
    expect(got['netbird-policy-0']?.severity).toBe('warning');
    expect(got['netbird-policy-0']?.fix).toContain('disable the default All policy');
  });

  test('published ports with NetBird leave who may reach them to the policy, and say so', async () => {
    const ports = `${NETBIRD.replace('owner = "omar@example.com"', 'owner = "sara@example.com"').replace(/\[\[agents\]\]\nid = "omar"\nowner = "sara@example.com"\n/, '')}\n[agents.publish]\nt3 = 7111\n\n[hub]\npublish = 7190\n`;
    const got = await checked({}, resolve(ports, { cluster__data: tmp, auth__netbird: { address: MINE } }));
    expect(got['netbird-acl']?.severity).toBe('warning');
    expect(got['netbird-address']).toBeUndefined();
  });

  test('without root the token is left to a root run', async () => {
    const c = new Checks();
    const { network } = doctorWith({
      util: { run: fakeRun(() => [0, STATUS]), isRoot: Effect.succeed(false) },
      probe: {
        netbirdCli: Effect.succeed('netbird'),
        listening: () => Effect.succeed(true),
        can: () => Effect.succeed(false),
      },
    });
    await Effect.runPromise(network.access(cluster(), c));
    const asked = byId(c.items)['netbird-token'];
    expect([asked?.severity, asked?.fix]).toEqual(['warning', 'run `sudo agentctl doctor` to include it']);
  });

  test('the status JSON, read loosely', () => {
    expect(statusOf(STATUS)).toEqual({
      up: true,
      connected: true,
      address: MINE,
      fqdn: 'agents.example.com',
      version: '0.70.0',
    });
    expect(statusOf('not json')).toEqual({ up: false, connected: false, address: '', fqdn: '', version: '' });
    expect(statusOf(JSON.stringify({ fqdn: 'Box.NetBird.Cloud.' })).fqdn).toBe('box.netbird.cloud');
  });
});

describe('the token as a secret', () => {
  test('agentctl secret set knows it, and setup asks for it only in netbird mode', async () => {
    const cfg = cluster();
    expect([...known(cfg).keys()]).toContain('netbird-token');
    expect(known(cfg).get('netbird-token')?.[1]).toBe(`${tmp}/secrets/netbird-token`);
    expect([...known(cfg).keys()]).toContain('netbird-setup-key');
    const base = utilWith();
    const nothingTyped = { isatty: Effect.succeed(false), stdin: Effect.succeed(''), prompt: () => Effect.succeed('') };
    const settings = SetupConfigService.make(base, doctorWith().probe, SecretsService.make(base, nothingTyped));
    expect((await Effect.runPromise(settings.neededSecrets(cfg))).map(([name]) => name)).toEqual(['netbird-token']);
    expect(await Effect.runPromise(settings.neededSecrets(resolve()))).not.toContainEqual([
      'netbird-token',
      expect.any(String),
    ]);
  });

  test('apply gives the gate its own copy, readable by its uid alone, and never rewrites it unchanged', async () => {
    const cfg = cluster();
    writeFileSync(`${tmp}/secrets/netbird-token`, `${TOKEN}\n`);
    const chown = mock((_path: string, _uid: number) => Effect.void);
    const files = applyWith(utilWith({ chown })).files;
    await Effect.runPromise(files.netbirdTokenCopy(cfg, new Plan(false)));
    const dst = `${tmp}/secrets/gate/netbird-token`;
    expect(readFileSync(dst, 'utf8')).toBe(TOKEN);
    expect(statSync(dst).mode & 0o777).toBe(0o400);
    const before = statSync(dst).mtimeMs;
    await Effect.runPromise(files.netbirdTokenCopy(cfg, new Plan(false)));
    expect(statSync(dst).mtimeMs).toBe(before);
  });

  test('no token saved means no copy', async () => {
    await Effect.runPromise(applyWith(utilWith()).files.netbirdTokenCopy(cluster(), new Plan(false)));
    expect(() => statSync(`${tmp}/secrets/gate/netbird-token`)).toThrow();
  });
});
