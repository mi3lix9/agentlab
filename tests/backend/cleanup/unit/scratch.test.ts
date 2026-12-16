// The cleanup of Claude Code's per-session scratch (scratch.service.ts, utils/scratch.ts): finished sessions go after
// SESSION_DAYS, big folders in scratch go after BUILD_CACHE_HOURS while the disk is above its warning level, a session
// with a process in it stays, and nothing outside <tmp>/claude-<uid> or behind a link is touched.
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diskOf, type Disk } from '@agentlab/core/storage';
import { HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import type { Proc } from '#backend/src/features/cleanup/utils/procs.ts';
import {
  CleanupScratchService,
  type CleanupScratch,
  type ScratchPlace,
} from '#backend/src/features/cleanup/scratch.service.ts';
import type { CleanupProcs } from '#backend/src/features/cleanup/procs.service.ts';
import { CleanupWalkService, type Walk } from '#backend/src/features/cleanup/walk.service.ts';
import { fakeHost } from '#tests/backend/support/host/helpers.ts';

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const GB = 10 ** 9;
const roomy: Disk = diskOf(100 * GB, 60 * GB);
const filling: Disk = diskOf(100 * GB, 15 * GB); // 85 %: above the warning level

// A /tmp with Claude's scratch: <tmp>/claude-0/<project>/<session>/scratchpad/<folder>/file, each aged by `ageH` hours.
function setup(): { tmp: string; session: (name: string, ageH: number, folders?: Record<string, number>) => string } {
  const tmp = mkdtempSync(join(tmpdir(), 'scratch-'));
  made.push(tmp);
  const session = (name: string, ageH: number, folders: Record<string, number> = {}): string => {
    const root = join(tmp, 'claude-0', '-proj', name);
    mkdirSync(join(root, 'scratchpad'), { recursive: true });
    writeFileSync(join(root, 'scratchpad', 'note.txt'), 'x');
    for (const [folder, folderAgeH] of Object.entries(folders)) {
      mkdirSync(join(root, 'scratchpad', folder), { recursive: true });
      const file = join(root, 'scratchpad', folder, 'data');
      writeFileSync(file, 'y'.repeat(4096));
      age(file, folderAgeH);
      age(join(root, 'scratchpad', folder), folderAgeH);
    }
    for (const p of [join(root, 'scratchpad', 'note.txt'), join(root, 'scratchpad'), root]) age(p, ageH);
    return root;
  };
  return { tmp, session };
}

function age(path: string, hours: number): void {
  const t = (Date.now() - hours * HOUR_MS) / SECOND_MS;
  utimesSync(path, t, t);
}

// The service over a fake disk (its level) and a walk that reports the folders named `big*` as 300 MB.
function scratchOf(disk: Disk, cwds: string[] = []): CleanupScratch {
  const real = CleanupWalkService.make();
  const walk: Walk = { ...real, size: (path) => (/\/big[^/]*$/.test(path) ? 3 * 10 ** 8 : real.size(path)) };
  const procs: CleanupProcs = {
    readProcs: () => Effect.succeed(cwds.map((cwd) => ({ cwd }) as Proc)),
    sweep: () => Effect.succeed([]),
  };
  return CleanupScratchService.make(fakeHost().host, procs, walk, () => disk);
}

const sweep = (
  s: CleanupScratch,
  tmp: string,
  dry = false,
  live: string[] = [],
): Promise<{ name: string; outcome: string; why: string; bytes: number }[]> => {
  const place: ScratchPlace = { dir: tmp, logical: tmp, agent: 'host', live };
  return Effect.runPromise(s.sweep(place, dry));
};

const names = (items: { name: string; outcome: string }[]): string[] => items.map((i) => `${i.outcome}: ${i.name}`);

describe('finished sessions', () => {
  test('a session untouched for two days goes, a recent one stays, a dry run only lists', async () => {
    const { tmp, session } = setup();
    const old = session('old-session', 3 * 24, { cache: 3 * 24 });
    const recent = session('recent-session', 1, { cache: 1 });
    const dry = await sweep(scratchOf(roomy), tmp, true);
    expect(names(dry)).toEqual(['cleaned: 1 scratch folders of finished sessions']);
    expect(existsSync(old)).toBe(true);

    const done = await sweep(scratchOf(roomy), tmp);
    expect(names(done)).toEqual(['cleaned: 1 scratch folders of finished sessions']);
    expect(done[0]?.why).toBe('untouched 2 days');
    expect(done[0]?.bytes).toBeGreaterThan(0);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(recent)).toBe(true);
  });

  test('a session with a process working in it stays, however old', async () => {
    const { tmp, session } = setup();
    const busy = session('busy-session', 5 * 24, { cache: 5 * 24 });
    const idle = session('idle-session', 5 * 24);
    const items = await sweep(scratchOf(roomy), tmp, false, [join(busy, 'scratchpad', 'cache')]);
    expect(names(items)).toEqual([
      'cleaned: 1 scratch folders of finished sessions',
      'skipped: 1 scratch folders in use',
    ]);
    expect(existsSync(busy)).toBe(true);
    expect(existsSync(idle)).toBe(false);
  });

  test('only claude-<uid> folders are looked at, and a link in them is never followed', async () => {
    const { tmp, session } = setup();
    const outside = mkdtempSync(join(tmpdir(), 'scratch-outside-'));
    made.push(outside);
    session('old', 4 * 24);
    mkdirSync(join(outside, 'proj', 's'), { recursive: true });
    writeFileSync(join(outside, 'proj', 's', 'keep'), 'keep');
    age(join(outside, 'proj', 's', 'keep'), 10 * 24);
    age(join(outside, 'proj', 's'), 10 * 24);
    symlinkSync(outside, join(tmp, 'claude-1')); // a link planted as another user's folder
    symlinkSync(outside, join(tmp, 'claude-0', 'linked-project'));
    mkdirSync(join(tmp, 'other', 'proj', 's'), { recursive: true });
    age(join(tmp, 'other', 'proj', 's'), 10 * 24);
    await sweep(scratchOf(roomy), tmp);
    expect(existsSync(join(outside, 'proj', 's', 'keep'))).toBe(true);
    expect(existsSync(join(tmp, 'other', 'proj', 's'))).toBe(true);
  });
});

describe('big folders in scratch', () => {
  test('while the disk is above its warning level, a big folder untouched six hours goes', async () => {
    const { tmp, session } = setup();
    const root = session('working', 0.1, { 'big-build-cache': 7, 'big-fresh': 1, small: 7 });
    const items = await sweep(scratchOf(filling), tmp);
    expect(names(items)).toEqual(['cleaned: 1 big folders in session scratch']);
    expect(items[0]?.why).toBe('untouched 6 h while the disk is above 80 %');
    expect(items[0]?.bytes).toBe(3 * 10 ** 8);
    expect(existsSync(join(root, 'scratchpad', 'big-build-cache'))).toBe(false);
    expect(existsSync(join(root, 'scratchpad', 'big-fresh'))).toBe(true); // touched an hour ago
    expect(existsSync(join(root, 'scratchpad', 'small'))).toBe(true); // too small to matter
    expect(existsSync(join(root, 'scratchpad', 'note.txt'))).toBe(true);
  });

  test('with room on the disk, big folders stay', async () => {
    const { tmp, session } = setup();
    const root = session('working', 0.1, { 'big-build-cache': 7 });
    expect(await sweep(scratchOf(roomy), tmp)).toEqual([]);
    expect(existsSync(join(root, 'scratchpad', 'big-build-cache'))).toBe(true);
  });

  test('a session in use keeps its big folders even on a full disk', async () => {
    const { tmp, session } = setup();
    const root = session('working', 0.1, { 'big-build-cache': 7 });
    const items = await sweep(scratchOf(filling), tmp, false, [join(root, 'scratchpad')]);
    expect(names(items)).toEqual(['skipped: 1 scratch folders in use']);
    expect(existsSync(join(root, 'scratchpad', 'big-build-cache'))).toBe(true);
  });
});

describe('the host agent and the agents', () => {
  test("the host agent's scratch is the host's /tmp, with the live processes' folders read from /proc", async () => {
    const { tmp, session } = setup();
    const busy = session('busy', 4 * 24);
    session('idle', 4 * 24);
    const items = await Effect.runPromise(scratchOf(roomy, [join(busy, 'scratchpad')]).host(false, undefined, tmp));
    expect(names(items)).toEqual([
      'cleaned: 1 scratch folders of finished sessions',
      'skipped: 1 scratch folders in use',
    ]);
    expect(existsSync(busy)).toBe(true);
  });

  test("an agent's scratch is read through its init's root, as that agent's own", async () => {
    const { tmp, session } = setup();
    const old = session('old', 4 * 24);
    const fake = fakeHost();
    fake.answer = (cmd) => (cmd[1] === 'inspect' ? { code: 0, out: '4242' } : { code: 0, out: '' });
    const seen: number[] = [];
    const procs: CleanupProcs = { readProcs: () => Effect.succeed([]), sweep: () => Effect.succeed([]) };
    const scratch = CleanupScratchService.make(
      fake.host,
      procs,
      CleanupWalkService.make(),
      () => roomy,
      (init) => {
        seen.push(init);
        return tmp;
      },
    );
    const items = await Effect.runPromise(scratch.agent('sara', 'c-sara', false));
    expect(seen).toEqual([4242]);
    expect(items.map((i) => i.agent)).toEqual(['sara']);
    expect(existsSync(old)).toBe(false);
    fake.answer = () => ({ code: 1, out: 'no such container' });
    expect(await Effect.runPromise(scratch.agent('sara', 'gone', false))).toEqual([]);
  });

  test('a session made now stays', async () => {
    const { tmp, session } = setup();
    const fresh = session('fresh', 0);
    expect(await sweep(scratchOf(roomy), tmp)).toEqual([]);
    expect(existsSync(fresh)).toBe(true);
  });
});
