import { describe, expect, test } from 'bun:test';
import {
  BLOCK_FREE,
  caps,
  diskOf,
  levelOf,
  overCap,
  poolFolders,
  refusal,
  SHARES,
  summarize,
  WARN_FREE,
} from '#packages/core/src/storage.ts';

const G = 2 ** 30;

describe('the budget', () => {
  test('warns at 80% and blocks at 95%', () => {
    expect(levelOf(79, 100)).toBe('ok');
    expect(levelOf(80, 100)).toBe('warn');
    expect(levelOf(95, 100)).toBe('block');
    expect(levelOf(5, 0)).toBe('ok');
  });

  test('the shares fill the pool exactly, and the parts outside it have none', () => {
    const c = caps(100 * G);
    expect(Object.values(SHARES).reduce((n, s) => n + s, 0)).toBe(100);
    expect(c.pool).toBe(72 * G);
    expect(c['build-cache']).toBe(8 * G);
    expect(c.images).toBe(0);
    expect(c.logs).toBe(0);
  });

  test('sums the parts in the pool, leaves the images and logs out of its %, and names those past their share', () => {
    const b = summarize(100 * G, { pool: 50 * G, 'build-cache': 12 * G, images: 20 * G, logs: G }, 1);
    expect(b.used).toBe(62 * G);
    expect(b.pct).toBe(62);
    expect(b.level).toBe('ok');
    expect(b.parts.filter((p) => !p.inPool).map((p) => p.key)).toEqual(['images', 'logs']);
    expect(overCap(b).map((p) => p.key)).toEqual(['build-cache']);
  });

  test('refuses new work at the block level, or when it would not fit', () => {
    const full = summarize(100 * G, { pool: 96 * G }, 1);
    expect(refusal(full, 'The build')).toContain("The build refused: agentlab's pool uses");
    const room = summarize(100 * G, { pool: 60 * G }, 1);
    expect(refusal(room, 'The build', 10 * G)).toBeNull();
    expect(refusal(room, 'The build', 50 * G)).toContain('it needs about');
  });
});

describe('the WSL disk', () => {
  test('reads full by its % or by what is left, whichever is worse', () => {
    expect(diskOf(120 * G, 60 * G).level).toBe('ok');
    expect(diskOf(120 * G, 20 * G).level).toBe('warn'); // 83%
    expect(diskOf(120 * G, 5 * G).level).toBe('block'); // 96%
    expect(diskOf(30 * G, WARN_FREE - 1).level).toBe('warn'); // 75% used, under 8 GB free
    expect(diskOf(20 * G, BLOCK_FREE - 1).level).toBe('block'); // 82% used, under 4 GB free
  });

  test('blocks the budget when it fills, though the pool has room', () => {
    const b = summarize(100 * G, { pool: 40 * G }, 1, diskOf(120 * G, 3 * G));
    expect(b.pool).toBe('ok');
    expect(b.level).toBe('block');
    expect(refusal(b, 'The build')).toContain('the WSL disk has');
    const tight = summarize(100 * G, { pool: 40 * G }, 1, diskOf(120 * G, 30 * G));
    expect(refusal(tight, 'The build', 27 * G)).toContain('the WSL disk has 32 GB free');
  });

  test('a budget measured before the WSL disk was parses with none', async () => {
    const { Budget } = await import('#packages/core/src/storage.ts');
    const old = { at: 1, budget: 1, used: 0, pct: 0, pool: 'ok', level: 'ok', parts: [] };
    expect(Budget.parse(old).wsl).toBeNull();
  });
});

describe('the folders kept in the pool', () => {
  test('every one has a subvolume in the pool; the build cache and the volumes have no place outside', () => {
    const got = poolFolders('/srv/al', '/srv/al/hostagent');
    expect(got.map(([n]) => n)).toEqual([
      'host-agent',
      'backups',
      'queues',
      'releases',
      'bun',
      'build-cache',
      'volumes',
    ]);
    expect(got.find(([n]) => n === 'queues')).toEqual(['queues', '/srv/al/queues', '/srv/al/agents/.agentlab/queues']);
    expect(got.find(([n]) => n === 'build-cache')?.[1]).toBe('');
    expect(poolFolders('/srv/al', '').map(([n]) => n)).not.toContain('host-agent');
  });
});
