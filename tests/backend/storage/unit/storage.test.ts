// Ported from host/tests/test_host.py: Watch (storage parts).
import { describe, expect, test } from 'bun:test';
import { closeSync, mkdirSync, mkdtempSync, openSync, statSync, writeFileSync, ftruncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EXTENT_DATA,
  EXTENT_SIZE,
  HEADER_SIZE,
  INLINE,
  KEY_SIZE,
  type Ioctl,
} from '#backend/src/features/storage/utils/stored.ts';
import { type Budget, diskOf, levelOf } from '@agentlab/core/storage';
import { HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect, Layer } from 'effect';
import { HostContext } from '#backend/src/core/host-context.ts';
import { StorageApplierService } from '#backend/src/features/storage/applier.service.ts';
import { StorageDisksService } from '#backend/src/features/storage/disks.service.ts';
import { StorageStoredService } from '#backend/src/features/storage/stored.service.ts';
import * as storage from '#backend/src/features/storage/utils/storage.ts';
import { fakeHost, write } from '#tests/backend/support/host/helpers.ts';

const disks = StorageDisksService.make();
const stored = StorageStoredService.make();
type TestHost = ReturnType<typeof fakeHost>['host'];
const applying = <A>(host: TestHost, use: (applier: StorageApplierService['Service']) => Effect.Effect<A, unknown>) =>
  Effect.runPromise(
    Effect.flatMap(Effect.service(StorageApplierService), use).pipe(
      Effect.provide(StorageApplierService.layer.pipe(Layer.provide(Layer.succeed(HostContext, host)))),
    ),
  );
const check = (host: TestHost, state: storage.StorageState) => applying(host, (a) => a.check(state));
const scan = (host: TestHost) => applying(host, (a) => a.scan);

describe('fill alerts', () => {
  test('fire once per level and rearm', () => {
    expect(storage.alertChange(79, 0)).toBeUndefined();
    expect(storage.alertChange(81, 0)).toEqual(['up', 80]);
    expect(storage.alertChange(85, 80)).toBeUndefined();
    expect(storage.alertChange(96, 80)).toEqual(['up', 95]);
    expect(storage.alertChange(74, 80)).toEqual(['down', 0]);
  });

  test('a disk reaching its warning level (80 %) starts the cleanup now, once per level', async () => {
    const { host, enqueued } = fakeHost();
    const state: storage.StorageState = {};
    const use = { size: 100, used: 75, avail: 25 };
    await storage.alert(host, state, '/p/sara', 'sara disk', use);
    expect(enqueued).toEqual([]); // under the level: nothing
    await storage.alert(host, state, '/p/sara', 'sara disk', { ...use, used: 85, avail: 15 });
    expect(enqueued.map((e) => [e.kind, e.data])).toEqual([['janitor', { why: 'sara disk at 85%' }]]);
    await storage.alert(host, state, '/p/sara', 'sara disk', { ...use, used: 86, avail: 14 });
    expect(enqueued).toHaveLength(1); // the same level again: no new run
    await storage.alert(host, state, '/p/sara', 'sara disk', { ...use, used: 92, avail: 8 });
    expect(enqueued).toHaveLength(2); // the next level
    expect(host.events.list(['alert']).map((e) => e.title)).toEqual(['💾 sara disk 92% full', '💾 sara disk 85% full']);
  });

  test('the WSL disk rising to its warn or block level runs the cleanup (the Docker GC with it), once per rise', async () => {
    const { host, enqueued } = fakeHost();
    const state: storage.StorageState = {};
    const G = 1e9;
    await storage.wslCleanup(host, state, diskOf(30 * G, 20 * G));
    expect(enqueued).toEqual([]);
    await storage.wslCleanup(host, state, diskOf(30 * G, 7 * G)); // 77% used, but under 8 GB free: warn
    await storage.wslCleanup(host, state, diskOf(30 * G, 6 * G));
    expect(enqueued.map((e) => e.kind)).toEqual(['janitor']);
    await storage.wslCleanup(host, state, diskOf(30 * G, 3 * G)); // under 4 GB free: block
    expect(enqueued).toHaveLength(2);
    await storage.wslCleanup(host, state, diskOf(30 * G, 6 * G)); // easing back: nothing new
    expect(enqueued).toHaveLength(2);
    expect(host.events.list(['cleanup']).map((e) => e.title)[0]).toBe('Cleanup started: WSL disk at 95% (3.0 GB free)');
  });
});

test('a finished cleanup makes the breakdown stale', () => {
  const { host } = fakeHost();
  const scanned = Date.now() - MINUTE_MS;
  host.events.record('cleanup', 'Cleanup started from the hub');
  expect(storage.cleanedSince(host, scanned)).toBe(false); // started is not finished
  host.events.record('cleanup', 'Cleanup freed 3.1 GB');
  expect(storage.cleanedSince(host, scanned)).toBe(true);
  expect(storage.cleanedSince(host, Date.now() + SECOND_MS)).toBe(false);
});

test('the breakdown waits while the server is busy, but not for more than a day', () => {
  const busy = { load: 20, cores: 6 };
  const quiet = { load: 2, cores: 6 };
  const old = { age: 4 * HOUR_MS, cleaned: false };
  expect(storage.scanDue(old, quiet)).toBe(true);
  expect(storage.scanDue(old, busy)).toBe(false);
  expect(storage.scanDue({ age: MINUTE_MS, cleaned: true }, quiet)).toBe(true);
  expect(storage.scanDue({ age: MINUTE_MS, cleaned: true }, busy)).toBe(false);
  expect(storage.scanDue({ age: MINUTE_MS, cleaned: false }, quiet)).toBe(false);
  expect(storage.scanDue({ age: 25 * HOUR_MS, cleaned: false }, busy)).toBe(true);
});

test('breakdown rows from du', () => {
  const du = '300000000\t/p/sara/workspace\n5000\t/p/sara/tmp\n900000000\t/p/sara';
  const rows = storage.breakdown(du, 'sara', '/p/sara');
  expect(rows.map((r) => [r.path, r.bytes])).toEqual([
    ['workspace', 300000000],
    ['', 900000000],
  ]);
  expect(rows[0]?.agent).toBe('sara');
});

test('the breakdown counts bytes as stored, and shared ones once', () => {
  const base = mkdtempSync(join(tmpdir(), 'stored-'));
  for (const path of ['repo/a', 'repo/b', 'worktrees/one/a', 'worktrees/one/deep/er/still/c', 'note'])
    write(join(base, path), '');
  const ino = (p: string): bigint => statSync(join(base, p), { bigint: true }).ino;
  // inode -> [offset, disk address, bytes on disk]; address 0 = inline, bytes = its data
  const extents = new Map<bigint, [number, number, number][]>([
    [ino('repo/a'), [[0, 4096, 100]]],
    [ino('repo/b'), Array.from({ length: 60 }, (_, i): [number, number, number] => [i * 4096, 8192 + i, 10])], // more than one answer
    [
      ino('worktrees/one/a'),
      [
        [0, 4096, 100],
        [4096, 12288, 7],
      ],
    ], // a reflink of repo/a, then its own change
    [ino('worktrees/one/deep/er/still/c'), [[0, 16384, 5]]],
    [ino('note'), [[0, 0, 30]]],
  ]);
  const fake: Ioctl = (_fd, _req, buf) => {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const objectid = view.getBigUint64(8, true);
    const minOffset = view.getBigUint64(24, true);
    let pos = KEY_SIZE;
    let n = 0;
    for (const [offset, at, size] of extents.get(objectid) ?? []) {
      if (BigInt(offset) < minOffset) continue;
      const itemLen = EXTENT_SIZE + (at ? 32 : size);
      if (pos + HEADER_SIZE + itemLen > buf.length) break;
      view.setBigUint64(pos + 8, objectid, true);
      view.setBigUint64(pos + 16, BigInt(offset), true);
      view.setUint32(pos + 24, EXTENT_DATA, true);
      view.setUint32(pos + 28, itemLen, true);
      const item = pos + HEADER_SIZE;
      view.setBigUint64(item + 8, BigInt(size), true);
      buf[item + 20] = at ? 1 : INLINE;
      if (at) {
        view.setBigUint64(item + EXTENT_SIZE, BigInt(at), true);
        view.setBigUint64(item + EXTENT_SIZE + 8, BigInt(size), true);
      }
      pos = item + itemLen;
      n += 1;
    }
    view.setUint32(64, n, true);
    return 0;
  };
  expect(Effect.runSync(stored.isBtrfs(base, fake))).toBe(true);
  const sizes = Effect.runSync(stored.walk(base, 2, new Set(), new Set(), fake));
  expect(sizes['repo']).toBe(100 + 600);
  expect(sizes['worktrees/one']).toBe(7 + 5); // the shared extent went to repo; the deep file rolls up
  expect('worktrees/one/deep' in sizes).toBe(false);
  expect(sizes['']).toBe(700 + 12 + 30);
  expect(Effect.runSync(stored.isBtrfs(base, () => -1))).toBe(false);
});

test('the storage check reports every agent', async () => {
  const { host, calls } = fakeHost();
  await check(host, {});
  const usage = host.store.load('usage.json') as { disks: Record<string, unknown>; pool: unknown };
  expect(Object.keys(usage.disks).sort()).toEqual(['omar', 'sara']);
  expect(usage.pool).toBeTruthy();
  // no breakdown yet: a scan unit is started
  const scan = calls.find((c) => c.cmd[0] === 'systemd-run' && c.cmd.includes('agentlab-watch-scan'))?.cmd ?? [];
  expect(scan).toContain('Slice=agentlab.slice');
  expect(scan).toContain('MemoryHigh=1536M'); // it holds every extent it counted
  expect(scan).toContain('MemoryMax=2G');
  // nor a budget measurement: its own unit, the same way
  const budget = calls.find((c) => c.cmd[0] === 'systemd-run' && c.cmd.includes('agentlab-watch-budget'))?.cmd ?? [];
  expect(budget.at(-1)).toBe('budget');
  expect(budget).toContain('IOSchedulingClass=idle');
  expect(budget).toContain('MemoryMax=1G');
});

test('a breakdown that never finishes is tried again at its next turn, or after a cleanup, not at every check', async () => {
  const { host, calls } = fakeHost();
  const scans = () => calls.filter((c) => c.cmd[0] === 'systemd-run' && c.cmd.includes('agentlab-watch-scan')).length;
  const state: storage.StorageState = {};
  await check(host, state);
  await check(host, state); // the unit is gone and left no breakdown
  expect(scans()).toBe(1);
  state.scanTried = Date.now() - 3 * HOUR_MS - MINUTE_MS;
  await check(host, state);
  expect(scans()).toBe(2);
  state.scanTried = Date.now() - MINUTE_MS;
  host.events.record('cleanup', 'Cleanup freed 2 GB');
  await check(host, state);
  expect(scans()).toBe(3);
});

describe('a scan or budget run that freezes', () => {
  test('its unit ends on its own after its time and is killed shortly after, so a frozen run does not hold the next', async () => {
    const { host, calls } = fakeHost();
    await check(host, {});
    const props = (unit: string): string[] =>
      calls
        .find((c) => c.cmd[0] === 'systemd-run' && c.cmd.includes(unit))
        ?.cmd.filter((p) => /^(Runtime|TimeoutStop)/.test(p)) ?? [];
    expect(props('agentlab-watch-scan')).toEqual(['RuntimeMaxSec=7200', 'TimeoutStopSec=30']);
    expect(props('agentlab-watch-budget')).toEqual(['RuntimeMaxSec=900', 'TimeoutStopSec=30']);
  });

  test('a unit stuck stopping (a process frozen in D) is not started over, and is said once', async () => {
    const fake = fakeHost();
    fake.answer = (cmd) => ({ code: 0, out: cmd[1] === 'is-active' ? 'deactivating' : '' });
    await check(fake.host, {});
    await check(fake.host, {});
    expect(fake.calls.some((c) => c.cmd[0] === 'systemd-run')).toBe(false);
    const said = fake.host.events.list(undefined, 50).filter((e) => e.title === 'agentlab-watch-scan is stuck');
    expect(said).toHaveLength(1);
    expect(said[0]?.detail).toContain('frozen in uninterruptible I/O');
    expect(said[0]?.ok).toBe(false);
  });

  test('a unit that is running is left alone', async () => {
    const fake = fakeHost();
    fake.answer = (cmd) => ({ code: 0, out: cmd[1] === 'is-active' ? 'active' : '' });
    await check(fake.host, {});
    expect(fake.calls.some((c) => c.cmd[0] === 'systemd-run')).toBe(false);
  });
});

describe('the disk budget', () => {
  const GB = 1e9;
  // the agents' part: `bytes` of a `cap` (0: no share to speak of)
  const budgetAt = (pct: number, at: number, bytes = 0, cap = 0): Budget => {
    const level = levelOf(pct, 100);
    return {
      at,
      budget: 100 * GB,
      used: pct * GB,
      pct,
      pool: level,
      level,
      parts: [{ key: 'pool', label: 'Agents', bytes, cap, inPool: true }],
      wsl: null,
    };
  };

  test('measured again only once it is old or a cleanup ran since', async () => {
    const { host, calls } = fakeHost();
    // a minute ago: still fresh, and the cleanup below is after it even when both land in one millisecond
    storage.saveUsage(host.store, { budget: budgetAt(50, Date.now() - MINUTE_MS) }); // usage.json keeps epoch seconds
    await check(host, {});
    expect(calls.some((c) => c.cmd.includes('agentlab-watch-budget'))).toBe(false);
    host.events.record('cleanup', 'Cleanup freed 3 GB');
    await check(host, {});
    expect(calls.some((c) => c.cmd[0] === 'systemd-run' && c.cmd.includes('agentlab-watch-budget'))).toBe(true);
  });

  test('heavy work is refused at 95% of the budget or of an agent share, never on a stale measurement', () => {
    const { host, cfg } = fakeHost();
    const t = 1_800_000_000_000;
    const shared = { ...cfg, storage: { ...cfg.storage, mode: 'shared' as const } };
    storage.saveUsage(host.store, { budget: budgetAt(96, t) });
    const all = storage.heavyRefusals(host.store, shared, 'This build', t);
    expect([...all.keys()].sort()).toEqual(['omar', 'sara']);
    expect(all.get('sara')).toStartWith("This build refused: agentlab's pool uses 96 GB of its 100 GB budget");
    expect(storage.budgetRefusal(host.store, 'The backup', t)).toStartWith('The backup refused:');
    expect(storage.heavyRefusals(host.store, shared, 'This build', t + HOUR_MS).size).toBe(0);
    storage.saveUsage(host.store, { budget: budgetAt(70, t, 59 * GB, 62 * GB) });
    expect(storage.budgetRefusal(host.store, 'The backup', t)).toBeNull();
    expect(storage.heavyRefusals(host.store, shared, 'This build', t).get('omar')).toBe(
      "This build refused: the agents' storage is 95% full (59 GB of 62 GB, the limit for new work is 95%). " +
        'Free space (sudo agentctl storage clean) or raise [storage] budget.',
    );
  });
});

test('disk conversions reach the hub with whose disk it is', async () => {
  const { host, calls, cfg } = fakeHost();
  const progress = { state: 'copying', at: 1, why: '', data: 9, started: 1, copied: 3, fresh: true };
  write(join(host.paths.state, 'convert-sara-example-com.json'), JSON.stringify(progress));
  write(join(host.paths.state, 'convert-omar-example-com.json'), JSON.stringify({ ...progress, state: 'done' }));
  write(join(host.paths.state, 'convert-broken.json'), '{');
  const base = cfg.agents[0];
  if (!base) throw new Error('no agent');
  const agents = [
    {
      ...base,
      id: 'sara',
      owner: 'Sara@example.com',
      path: '/p/sara-example-com/sara',
      storage_unit: '/p/sara-example-com',
    },
    {
      ...base,
      id: 'omar',
      owner: 'omar@example.com',
      path: '/p/omar-example-com/omar',
      storage_unit: '/p/omar-example-com',
    },
  ];
  const fake = fakeHost({ data: host.paths.data });
  fake.answer = () => ({ code: 0, out: 'active' });
  const got = await Effect.runPromise(disks.converts(fake.host, agents));
  expect(Object.keys(got)).toEqual(['sara-example-com']); // a done one is left out, as is a file it can't read
  expect(got['sara-example-com']).toMatchObject({
    state: 'copying',
    copied: 3,
    agents: ['sara'],
    owners: ['sara@example.com'],
    running: true,
  });
  expect(fake.calls.map((c) => c.cmd)).toEqual([['systemctl', 'is-active', 'agentlab-convert-sara-example-com']]);
  write(join(host.paths.state, 'convert-pool.json'), JSON.stringify(progress));
  expect((await Effect.runPromise(disks.converts(host, agents)))['pool']?.agents).toEqual(['sara', 'omar']); // the pool holds everyone
  expect(calls).toBeDefined();
});

test('each disk says its filesystem, and when it became btrfs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kind-'));
  const mounts = join(dir, 'mounts');
  writeFileSync(
    mounts,
    '/dev/loop0 /p/sara-example-com ext4 rw 0 0\n/dev/loop1 /p/omar-example-com ext4 rw 0 0\n' +
      '/dev/loop2 /p/omar-example-com btrfs rw,compress=zstd:1 0 0\n/dev/loop3 /p/lina-example-com btrfs rw 0 0\n',
  );
  write(join(dir, 'convert-omar-example-com.json'), JSON.stringify({ state: 'done', at: 1764600000 }));
  write(join(dir, 'convert-sara-example-com.json'), JSON.stringify({ state: 'copying', at: 5 }));
  const kind = (mount: string, disk: string) => Effect.runSync(disks.kind(mount, disk, dir, mounts));
  expect(kind('/p/sara-example-com', 'sara-example-com')).toEqual({ fs: 'ext4' }); // converting
  // the btrfs mount over the old one is what is in use
  expect(kind('/p/omar-example-com', 'omar-example-com')).toEqual({
    fs: 'btrfs',
    converted: 1764600000 * SECOND_MS, // convert-*.json is agentctl's, in epoch seconds
  });
  expect(kind('/p/lina-example-com', 'lina-example-com')).toEqual({ fs: 'btrfs' }); // made btrfs
  expect(kind('/p/gone', 'gone')).toEqual({});
});

test('disk images say their real size and whether an agent uses them', () => {
  const { host, cfg } = fakeHost();
  mkdirSync(host.paths.disks, { recursive: true });
  for (const name of ['sara-example-com', 'alex-example-org']) {
    const fd = openSync(join(host.paths.disks, `${name}.img`), 'w');
    ftruncateSync(fd, 10 * 2 ** 30); // sparse
    closeSync(fd);
  }
  const base = cfg.agents[0];
  if (!base) throw new Error('no agent');
  const agents = [{ ...base, id: 'sara', path: '/p/s/sara', storage_unit: '/p/sara-example-com' }];
  const images = (perPerson: boolean, pool: string) =>
    Effect.runSync(disks.images(host.paths.disks, agents, perPerson, pool));
  const got = new Map(images(true, '').map((i) => [i.person, i]));
  expect([got.get('sara-example-com')?.used, got.get('alex-example-org')?.used]).toEqual([true, false]);
  expect(got.get('alex-example-org')?.size).toBe(10 * 2 ** 30);
  expect(got.get('alex-example-org')?.real ?? 0).toBeLessThan(2 ** 20); // what it takes on the host, not what ls shows
  const pooled = images(false, join(host.paths.disks, 'sara-example-com.img'));
  expect(pooled.map((i) => i.used)).toEqual([false, true]); // shared storage: only the pool image is in use
});

test('a scan of folders off btrfs reads du, and keeps the rest of usage.json', async () => {
  const fake = fakeHost();
  const { host, cfg } = fake;
  host.store.dump('usage.json', { at: 1, disks: { sara: null } });
  const sara = cfg.agents[0]?.path ?? '';
  fake.answer = (cmd) =>
    cmd[0] === 'du' && cmd.at(-1) === sara
      ? { code: 0, out: `900000000\t${sara}\n300000000\t${sara}/workspace` }
      : { code: 0, out: '' };
  await scan(host);
  const usage = host.store.load('usage.json') as { at: number; scan: { items: unknown[]; stored: boolean } };
  expect(usage.at).toBe(1);
  expect(usage.scan.stored).toBe(true);
  expect(usage.scan.items).toContainEqual({ agent: 'sara', path: 'workspace', bytes: 300000000 });
  expect(host.events.list(['scan'])[0]?.title).toBe('Storage breakdown updated');
});
