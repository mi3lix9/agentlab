// Ported from host/tests/test_host.py: Watch (inventory parts, and the hub's requests, now the host API's checks).
import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { StacksInventoryService } from '#backend/src/features/stacks/inventory.service.ts';
import { tag, extraNetworks, type NetworkFix } from '#backend/src/features/stacks/utils/inventory.ts';
import { knownContainer } from '#backend/src/features/stacks/utils/known.ts';
import type { Container } from '@agentlab/core/host';
import { fakeHost, rejection, write } from '#tests/backend/support/host/helpers.ts';
import { join } from 'node:path';

const line = (o: object): string => JSON.stringify(o);

const inventory = StacksInventoryService.make();
type TestHost = ReturnType<typeof fakeHost>['host'];
const stacks = (root: string) => inventory.stacks(root);
const networkFixes = (host: TestHost, rows: readonly Container[]) =>
  Effect.runPromise(inventory.networkFixes(host, rows));
const applyFix = (host: TestHost, fix: NetworkFix) => Effect.runPromise(inventory.applyFix(host, fix));

test('extra stacks are shown, and only known stacks are touched', () => {
  const rows = tag(
    [
      line({
        Names: 'jellyfin',
        Labels: 'com.docker.compose.project=media-jellyfin,com.docker.compose.service=jellyfin',
        State: 'running',
      }),
      line({ Names: 'stray', Labels: '', State: 'running' }),
    ],
    [],
    ['media-jellyfin'],
  );
  const { host } = fakeHost();
  host.store.dump('containers.json', { at: 1, items: rows, stacks: [] });
  expect(rows.find((r) => r.name === 'jellyfin')?.stack).toBe('media-jellyfin');
  expect(knownContainer(host, 'jellyfin', false)).toBe(true);
  expect(knownContainer(host, 'stray', false)).toBe(false);
});

test('an extra stack can be a Coolify project', () => {
  const coolify = (u: string, svc: string, p: string): string =>
    `com.docker.compose.project=${u},com.docker.compose.service=${svc},coolify.projectName=${p}`;
  const rows = tag(
    [
      ['u1', 'jellyfin', 'media'],
      ['u2', 'sonarr', 'media'],
      ['u3', 'secret', 'other'],
    ].map(([u = '', svc = '', p = '']) => line({ Names: `${svc}-x`, Labels: coolify(u, svc, p), State: 'running' })),
    [],
    ['media'],
  );
  const by = new Map(rows.map((r) => [r.name, r]));
  expect(['jellyfin-x', 'sonarr-x', 'secret-x'].map((n) => by.get(n)?.stack)).toEqual(['media', 'media', '']);
  expect(by.get('jellyfin-x')?.service).toBe('jellyfin');
  const { host } = fakeHost();
  host.store.dump('containers.json', { at: 1, items: rows, stacks: [] });
  expect(knownContainer(host, 'sonarr-x', false)).toBe(true);
  expect(knownContainer(host, 'secret-x', false)).toBe(false);
});

test("the checks' own containers are left out", () => {
  const rows = tag(
    [
      line({ Names: 'busy_snyder', Labels: 'agentlab.check=1', State: 'dead' }),
      line({ Names: 'stray', Labels: '', State: 'running' }),
    ],
    [],
  );
  expect(rows.map((r) => r.name)).toEqual(['stray']);
});

test("the hub may restart our containers, not Coolify's (whose logs it may read)", () => {
  const { host } = fakeHost();
  host.store.dump('containers.json', {
    at: 1,
    items: [
      {
        name: 'hub-1',
        service: 'hub',
        stack: 'agentlab-core',
        state: 'running',
        status: null,
        image: null,
        created: null,
      },
      {
        name: 'coolify-db',
        service: 'coolify-db',
        stack: 'coolify',
        state: 'running',
        status: null,
        image: null,
        created: null,
      },
    ],
    stacks: [],
  });
  expect(knownContainer(host, 'hub-1', false)).toBe(true);
  expect(knownContainer(host, 'coolify-db', false)).toBe(false);
  expect(knownContainer(host, 'coolify-db', true)).toBe(true);
  expect(knownContainer(host, '../../etc', true)).toBe(false);
});

test('agents are kept off the networks Coolify adds, each change on the feed', async () => {
  expect(extraNetworks(['agentlab-sara', 'u1', 'agentlab-omar'], 'sara')).toEqual(['agentlab-omar', 'u1']);
  expect(extraNetworks(['agentlab-sara'], 'sara')).toEqual([]);
  const fake = fakeHost();
  fake.answer = (cmd) =>
    cmd[1] === 'inspect' ? { code: 0, out: JSON.stringify({ 'agentlab-sara': {}, u1: {} }) } : { code: 0, out: '' };
  const rows = [
    {
      name: 'agent-u1',
      stack: 'agentlab-agent-sara',
      service: 'agent',
      state: 'running',
      status: null,
      image: null,
      created: null,
    },
    {
      name: 'files-u1',
      stack: 'agentlab-agent-sara',
      service: 'files',
      state: 'running',
      status: null,
      image: null,
      created: null,
    },
  ];
  const fixes = await networkFixes(fake.host, rows);
  expect(fixes).toEqual([{ container: 'agent-u1', service: 'agent', connect: [], disconnect: ['u1'], agent: 'sara' }]);
  for (const fix of fixes) await applyFix(fake.host, fix);
  expect(fake.calls.filter((c) => c.cmd[1] === 'network').map((c) => c.cmd)).toEqual([
    ['docker', 'network', 'disconnect', 'u1', 'agent-u1'],
  ]);
  expect(fake.host.events.list(['network'])[0]?.title).toBe('sara agent isolated again after a deploy');
});

test('the core services are joined to every agent network they miss; a failed join is tried again', async () => {
  const fake = fakeHost();
  fake.answer = (cmd) =>
    cmd[1] === 'inspect'
      ? { code: 0, out: JSON.stringify({ 'agentlab-sara': {} }) }
      : { code: 1, out: 'no such network' };
  const rows = [
    {
      name: 'gate-1',
      stack: 'agentlab-core',
      service: 'gate',
      state: 'running',
      status: null,
      image: null,
      created: null,
    },
  ];
  const [fix] = await networkFixes(fake.host, rows);
  expect(fix).toEqual({ container: 'gate-1', service: 'gate', connect: ['agentlab-omar'], disconnect: [], agent: '' });
  if (!fix) throw new Error('no fix');
  expect((await rejection(applyFix(fake.host, fix))).message).toContain('no such network');
  // no alias: the edge finds `gate` on the edge network alone, the only address the gate answers
  expect(fake.calls.at(-1)?.cmd).toEqual(['docker', 'network', 'connect', 'agentlab-omar', 'gate-1']);
});

test('the inventory tags containers by Compose project (or Coolify uuid)', () => {
  const rows = tag(
    [
      line({
        Names: 'edge-1',
        Labels: 'com.docker.compose.project=agentlab-core,com.docker.compose.service=edge',
        State: 'running',
      }),
      line({
        Names: 'agent-u1',
        Labels: 'com.docker.compose.project=u1,com.docker.compose.service=agent',
        State: 'running',
      }),
      line({ Names: 'coolify-db', Labels: '', State: 'running' }),
      'not json',
    ],
    [
      { id: 'agentlab-core', uuid: '', file: '' },
      { id: 'agentlab-agent-sara', uuid: 'u1', file: '' },
    ],
  );
  expect(rows.map((r) => [r.service, r.stack])).toEqual([
    ['edge', 'agentlab-core'],
    ['agent', 'agentlab-agent-sara'],
    ['coolify-db', 'coolify'],
  ]);
});

test('stacks are the rendered compose folders, with their Coolify uuid', () => {
  const { host } = fakeHost();
  write(join(host.paths.compose, 'agentlab-core', 'docker-compose.yml'), '');
  write(join(host.paths.compose, 'agentlab-agent-sara', 'docker-compose.yml'), '');
  write(join(host.paths.compose, 'agentlab-agent-sara', '.coolify-service-uuid'), 'u1\n');
  write(join(host.paths.compose, 'half', 'other.yml'), '');
  expect(stacks(host.paths.compose).map((s) => [s.id, s.uuid])).toEqual([
    ['agentlab-agent-sara', 'u1'],
    ['agentlab-core', ''],
  ]);
});

test('a network already as the fix wants it is done, so a retry after a deploy got there first succeeds', async () => {
  const fake = fakeHost();
  fake.answer = (cmd) =>
    cmd[2] === 'disconnect'
      ? { code: 1, out: 'Error response from daemon: container d4a7 is not connected to network u1' }
      : {
          code: 1,
          out: 'Error response from daemon: endpoint with name gate-1 already exists in network agentlab-omar',
        };
  await applyFix(fake.host, {
    container: 'agent-u1',
    service: 'agent',
    connect: [],
    disconnect: ['u1'],
    agent: 'sara',
  });
  await applyFix(fake.host, {
    container: 'gate-1',
    service: 'gate',
    connect: ['agentlab-omar'],
    disconnect: [],
    agent: '',
  });
  expect(fake.calls.filter((c) => c.cmd[1] === 'network')).toHaveLength(2);
  expect(fake.host.events.list(['network'])).toEqual([]); // nothing was changed, so nothing is announced
});
