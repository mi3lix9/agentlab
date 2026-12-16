import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  diskAt,
  freshStored,
  measureParts,
  sourceOf,
  type Kept,
  type Places,
  type Run,
} from '#packages/platform/src/storage/measure.ts';

const dir = mkdtempSync(join(tmpdir(), 'storage-measure-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('which disk a path is on', () => {
  const mounts = join(dir, 'mounts');
  writeFileSync(
    mounts,
    [
      '/dev/sde / ext4 rw 0 0',
      '/dev/loop0 /srv/agentlab/agents btrfs rw 0 0',
      '/dev/loop0 /srv/agentlab/hostagent btrfs rw 0 0',
    ].join('\n'),
  );

  test('the longest mount over it wins, a bind mount from the pool reads as the pool', () => {
    expect(sourceOf('/srv/agentlab/agents/sara', mounts)).toBe('/dev/loop0');
    expect(sourceOf('/srv/agentlab/hostagent/home', mounts)).toBe('/dev/loop0');
    expect(sourceOf('/srv/agentlab/backups', mounts)).toBe('/dev/sde');
    expect(sourceOf('/srv/agentlab/agentsx', mounts)).toBe('/dev/sde');
  });

  test('nothing when the mount table cannot be read', () => {
    expect(sourceOf('/x', join(dir, 'missing'))).toBe('');
  });
});

describe('the parts kept in the pool', () => {
  // du answers by path; Docker has a 2 GB build cache of its own and two of agentlab's volumes, one bound into the pool
  const df = JSON.stringify({
    Images: [],
    Volumes: [
      { Name: 'agentlab-check-ts-cache', Labels: 'agentlab.check=1', Size: '300MB', Links: '0' },
      { Name: 'agentlab-hub-web-modules', Labels: 'agentlab.check=1,agentlab.pool=1', Size: '900MB', Links: '1' },
    ],
    BuildCache: [{ Size: '2GB', InUse: 'false' }],
  });
  function exec(sizes: Record<string, number>): Run {
    return (argv) => {
      if (argv[0] === 'du') return { code: 0, out: `${sizes[argv.at(-1) ?? ''] ?? 0}\t${argv.at(-1)}` };
      if (argv[0] === 'docker') return { code: 0, out: df };
      return { code: 0, out: '' };
    };
  }
  const kept = (sub: string): Kept[] => [
    { part: 'queues', path: join(dir, 'queues'), sub: join(sub, 'queues') },
    { part: 'releases', path: join(dir, 'releases'), sub: join(sub, 'releases') },
    { part: 'releases', path: join(dir, 'bun'), sub: join(sub, 'bun') },
    { part: 'build-cache', path: '', sub: join(sub, 'build-cache') },
  ];

  test("each counts in its part; the build cache is Docker's own until agentlab's builder holds it in the pool", () => {
    const sub = join(dir, 'pool', '.agentlab');
    for (const f of ['queues', 'releases', 'bun']) mkdirSync(join(dir, f), { recursive: true });
    const places: Places = { budget: 100e9, pools: [], folders: [], kept: kept(sub), root: '' };
    const sizes = {
      [join(dir, 'queues')]: 1e8,
      [join(dir, 'releases')]: 5e8,
      [join(dir, 'bun')]: 1e8,
      [join(sub, 'build-cache')]: 7e9,
    };
    const before = measureParts(places, exec(sizes));
    expect([before.queues, before.releases, before['build-cache'], before.volumes]).toEqual([1e8, 6e8, 2e9, 3e8]);
    mkdirSync(join(sub, 'build-cache'), { recursive: true });
    expect(measureParts(places, exec(sizes))['build-cache']).toBe(7e9);
  });

  test("the agents' plain folders count what the scan found stored, du only without it", () => {
    const agents = join(dir, 'agents');
    mkdirSync(agents, { recursive: true });
    const places: Places = { budget: 100e9, pools: [], folders: [agents], kept: [], root: '' };
    const sizes = { [agents]: 498e9 }; // du on a compressed btrfs: every copy, uncompressed
    expect(measureParts(places, exec(sizes)).pool).toBe(498e9);
    expect(measureParts(places, exec(sizes), undefined, 142e9).pool).toBe(142e9);
    expect(measureParts(places, exec(sizes), undefined, 0).pool).toBe(0);
  });

  test("the scan's stored total stands in only while it is under 6 h old, and only with rows", () => {
    const at = 1_800_000_000_000;
    expect(freshStored([100e9, 42e9], at - 5 * 3_600_000, at)).toBe(142e9);
    expect(freshStored([100e9, 42e9], at - 7 * 3_600_000, at)).toBeUndefined();
    expect(freshStored([], at, at)).toBeUndefined();
  });

  test('the WSL disk only where there is one', () => {
    expect(diskAt('')).toBeNull();
    const d = diskAt(dir);
    expect(d && d.size > 0 && d.free <= d.size).toBe(true);
  });
});
