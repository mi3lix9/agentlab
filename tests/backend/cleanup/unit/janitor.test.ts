// Ported from host/tests/test_host.py: Dedupe, BuildCachesAndTranscripts, Janitor, Trim, CleanupEvent, ScratchBuilds,
// WorktreeNotice (the agent image's agent-worktree-remove, which the janitor feeds).
import { afterAll, describe, expect, mock, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { replaceFile } from '@agentlab/platform/files/safe';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { CleanupCachesService } from '#backend/src/features/cleanup/caches.service.ts';
import { CleanupDedupeService, type CleanupDedupe } from '#backend/src/features/cleanup/dedupe.service.ts';
import { CleanupLeftoversService } from '#backend/src/features/cleanup/leftovers.service.ts';
import { CleanupLogService } from '#backend/src/features/cleanup/log.service.ts';
import { CleanupProcsService } from '#backend/src/features/cleanup/procs.service.ts';
import { CleanupScanService } from '#backend/src/features/cleanup/scan.service.ts';
import type { CleanupScratch } from '#backend/src/features/cleanup/scratch.service.ts';
import { CleanupService } from '#backend/src/features/cleanup/service.ts';
import { CleanupTidyService } from '#backend/src/features/cleanup/tidy.service.ts';
import { StacksInventoryService } from '#backend/src/features/stacks/inventory.service.ts';
import { StorageDisksService } from '#backend/src/features/storage/disks.service.ts';
import {
  DOCKER_PRUNE,
  SCRATCH_DAYS,
  SCRATCH_FULL_DAYS,
  TRANSCRIPT_FULL_DAYS,
} from '#backend/src/features/cleanup/utils/janitor.ts';
import { CleanupWalkService, type Walk } from '#backend/src/features/cleanup/walk.service.ts';
import type { Host } from '#backend/src/core/host-context.ts';
import { accountsAnswer, fakeHost, NO_SCRATCH, worktreesAnswer, write } from '#tests/backend/support/host/helpers.ts';
import { REPO } from '#tests/support/repo.ts';

const DAY = DAY_MS;

// A file's times are epoch seconds to the file system calls and epoch ms everywhere else.
const stamped = (path: string, atMs: number): void => {
  utimesSync(path, atMs / SECOND_MS, atMs / SECOND_MS);
};

// The cleanup's parts over a host, with the walk or the dedupe replaced where a test spies on it.
function parts(host: Host, over: { walk?: Walk; dedupe?: CleanupDedupe; scratch?: CleanupScratch } = {}) {
  const walk = over.walk ?? CleanupWalkService.make();
  const scan = CleanupScanService.make(host, walk);
  const log = CleanupLogService.make(host);
  const dedupe = over.dedupe ?? CleanupDedupeService.make();
  const tidy = CleanupTidyService.make(
    host,
    CleanupProcsService.make(host),
    scan,
    CleanupCachesService.make(walk),
    dedupe,
    log,
    StacksInventoryService.make(),
    StorageDisksService.make(),
    over.scratch ?? NO_SCRATCH,
  );
  return { scan, tidy, log, dedupe };
}

// What the folder walks need no host for.
const folders = parts({} as Host);
const scanOf = folders.scan;
const turboEntries = (...a: Parameters<typeof scanOf.turboEntries>): Promise<string[]> =>
  Effect.runPromise(scanOf.turboEntries(...a));
const oldTranscripts = (...a: Parameters<typeof scanOf.oldTranscripts>): Promise<string[]> =>
  Effect.runPromise(scanOf.oldTranscripts(...a));
const staleBuilds = (...a: Parameters<typeof scanOf.staleBuilds>): Promise<string[]> =>
  Effect.runPromise(scanOf.staleBuilds(...a));
const clear = (...a: Parameters<typeof scanOf.clear>): Promise<[string[], number]> =>
  Effect.runPromise(scanOf.clear(...a));
const clearBuilds = (...a: Parameters<typeof scanOf.clearBuilds>): Promise<[string[], number]> =>
  Effect.runPromise(scanOf.clearBuilds(...a));
const dedupe = (...a: Parameters<typeof folders.dedupe.dedupe>): Promise<[number, number]> =>
  Effect.runPromise(folders.dedupe.dedupe(...a));
const share = (...a: Parameters<typeof folders.dedupe.share>): Promise<boolean> =>
  Effect.runPromise(folders.dedupe.share(...a));

function put(root: string, rel: string, data: string | Uint8Array, ageMs = 2 * HOUR_MS): string {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, data);
  stamped(p, Date.now() - ageMs);
  return p;
}

const ino = (p: string): number => statSync(p).ino;

describe('dedupe', () => {
  test('identical package files across worktrees become one', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dd-'));
    const big = 'x'.repeat(8192);
    const a = put(ws, 'worktrees/app/t3-1/node_modules/react/index.js', big);
    const b = put(ws, 'worktrees/app/t3-2/node_modules/react/index.js', big);
    const c = put(ws, 'app/packages/ui/node_modules/react/index.js', big);
    const other = put(ws, 'worktrees/app/t3-2/node_modules/vue/index.js', 'y'.repeat(8192));
    expect(await dedupe([ws])).toEqual([2, 2 * 8192]);
    expect(new Set([a, b, c].map(ino)).size).toBe(1);
    expect(ino(other)).not.toBe(ino(a));
    expect(await dedupe([ws])).toEqual([0, 0]);
  });

  test('source files, fresh installs and dry runs are left alone', async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dd-'));
    const big = 'z'.repeat(8192);
    const src = [put(ws, 'worktrees/app/t3-1/src/data.json', big), put(ws, 'worktrees/app/t3-2/src/data.json', big)];
    const fresh = [
      put(ws, 'worktrees/app/t3-1/node_modules/x/a.js', big, 10),
      put(ws, 'worktrees/app/t3-2/node_modules/x/a.js', big, 10),
    ];
    const old = [put(ws, 'a/node_modules/y/b.js', `${big}1`), put(ws, 'b/node_modules/y/b.js', `${big}1`)];
    expect(await dedupe([ws], true)).toEqual([1, 8193]);
    for (const pair of [src, fresh, old]) expect(ino(pair[0] ?? '')).not.toBe(ino(pair[1] ?? ''));
  });

  test("copies in home and bun's own cache share with the workspace; transcripts are never walked", async () => {
    const ws = mkdtempSync(join(tmpdir(), 'dd-'));
    const big = 'w'.repeat(8192);
    const inWs = put(ws, 'workspace/app/node_modules/next/dist/server.js', big);
    const copy = put(ws, 'home/r3/w1/node_modules/next/dist/server.js', big); // a chat's full copy of the repo
    const cache = put(ws, 'home/.bun/install/cache/next@15.0.0/dist/server.js', big);
    const skipped = put(ws, 'home/.claude/projects/x/node_modules/a.js', big);
    const [linked] = await dedupe([join(ws, 'workspace'), join(ws, 'home')]);
    expect(linked).toBe(2);
    expect(new Set([inWs, copy, cache].map(ino)).size).toBe(1);
    expect(ino(skipped)).not.toBe(ino(inWs));
  });
});

describe('build caches and transcripts', () => {
  const now = Date.now();
  const putAged = (root: string, rel: string, days: number): string => put(root, rel, 'x'.repeat(4096), days * DAY);

  test('old Turborepo cache entries go wherever the repo is', async () => {
    const root = mkdtempSync(join(tmpdir(), 'turbo-'));
    const old = putAged(root, 'workspace/platform/.turbo/cache/abc.tar.zst', 5);
    const fresh = putAged(root, 'workspace/platform/.turbo/cache/def.tar.zst', 1);
    const copy = putAged(root, 'home/r3/w1/.turbo/cache/ghi.tar.zst', 4);
    putAged(root, 'workspace/platform/node_modules/pkg/.turbo/cache/zzz.tar.zst', 9); // a package's own: not ours
    putAged(root, 'workspace/platform/.turbo/daemon/log.txt', 9); // only the cache
    expect((await turboEntries(root, now)).sort()).toEqual([old, copy].sort());
    expect(await turboEntries(root, now, 0)).toContain(fresh); // storage filling: every entry
    const [gone, freed] = await clear(root, await turboEntries(root, now), false);
    expect(gone).toHaveLength(2);
    expect(freed).toBeGreaterThan(0);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test('old Claude and Codex sessions go, and nothing else there', async () => {
    const root = mkdtempSync(join(tmpdir(), 'talk-'));
    const claude = putAged(root, 'home/.claude/projects/-workspace/old.jsonl', 40);
    const codex = putAged(root, 'home/.codex/sessions/2026/10/01/rollout.jsonl', 40);
    const recent = putAged(root, 'home/.claude/projects/-workspace/new.jsonl', 3);
    putAged(root, 'home/.claude/settings.json', 90); // not a session
    expect((await oldTranscripts(root, now)).sort()).toEqual([claude, codex].sort());
    expect(await oldTranscripts(root, now, TRANSCRIPT_FULL_DAYS)).not.toContain(recent);
  });
});

describe('idle worktrees', () => {
  async function idle(o: { rc?: number; out?: string | ((now: number) => string) }): Promise<string[]> {
    const fake = fakeHost();
    const root = mkdtempSync(join(tmpdir(), 'wt-'));
    const now = Date.now();
    for (const wt of ['done', 'recent', 'live', 'orphan', 'orphan-new', 'delegated', 'delegated-now']) {
      write(join(root, 'workspace/worktrees/app', wt, '.git'), '');
    }
    write(join(root, 'workspace/worktrees/review-6148/.git'), ''); // made by a chat's own `git worktree add`
    for (const old of ['app/orphan', 'review-6148']) stamped(join(root, 'workspace/worktrees', old), now - 5 * DAY);
    const out = typeof o.out === 'function' ? o.out(now) : (o.out ?? '');
    fake.answer = () => ({ code: o.rc ?? 0, out });
    const got = await Effect.runPromise(parts(fake.host).scan.idleWorktrees('sara', 'c1', root, now));
    expect(fake.calls[0]?.cmd.slice(0, 7)).toEqual(['docker', 'exec', '-i', '-u', 'agent', 'c1', 'curl']);
    expect(fake.calls[0]?.cmd.at(-1)).toBe('http://127.0.0.1:8790/api/t3/worktrees');
    return got;
  }

  test('a worktree goes once its chats are done long enough, or no chat knows it for days', async () => {
    const answer = (now: number): string => {
      const [old, fresh] = [now - 20 * HOUR_MS, now - HOUR_MS];
      const done: Record<string, number | null> = {
        done: old,
        recent: fresh,
        live: null,
        delegated: old,
        'delegated-now': fresh,
      };
      return worktreesAnswer(
        Object.fromEntries(Object.entries(done).map(([wt, t]) => [`/workspace/worktrees/app/${wt}`, t])),
      ).out;
    };
    expect((await idle({ out: answer })).sort()).toEqual([
      '/workspace/worktrees/app/delegated',
      '/workspace/worktrees/app/done',
      '/workspace/worktrees/app/orphan',
      '/workspace/worktrees/review-6148',
    ]);
  });

  test('a project of several repos keeps one folder per thread, with a worktree per repo', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wt-multi-'));
    const now = Date.now();
    const base = join(root, 'home/.t3/worktrees/workspace');
    const trees = '/home/agent/.t3/worktrees/workspace';
    for (const thread of ['done', 'live', 'orphan', 'orphan-new'])
      for (const repo of ['platform', 'hub']) write(join(base, thread, repo, '.git'), '');
    write(join(base, 'live-gone/hub/.git'), ''); // its chat's own repo folder is gone; the chat is still live
    for (const worktree of ['orphan/platform', 'orphan/hub', 'live-gone/hub'])
      stamped(join(base, worktree), now - 5 * DAY);
    // T3 records the repo a chat works in (platform), never its sibling worktrees (hub)
    const chats = new Map<string, number | null>([
      [`${trees}/done/platform`, now - 20 * HOUR_MS],
      [`${trees}/live/platform`, null],
      [`${trees}/live-gone/platform`, null],
    ]);
    const got = await Effect.runPromise(
      parts(fakeHost().host).scan.idleWorktrees('sara', 'c1', root, now, undefined, undefined, Effect.succeed(chats)),
    );
    expect(got.sort()).toEqual([
      `${trees}/done/hub`,
      `${trees}/done/platform`,
      `${trees}/orphan/hub`,
      `${trees}/orphan/platform`,
    ]);
  });

  test('an agent that cannot say keeps every worktree', async () => {
    expect(await idle({ out: accountsAnswer({ known: false, trees: {} }).out })).toEqual([]); // no T3 database yet
    expect(await idle({ rc: 7, out: 'curl: (7) Failed to connect' })).toEqual([]);
    expect(await idle({ out: accountsAnswer({ error: 't3 timed out' }, 504).out })).toEqual([]);
    expect(await idle({ out: 'Traceback ...' })).toEqual([]);
    expect(await idle({ rc: 1, out: 'TimeoutExpired: docker exec took over 65 s' })).toEqual([]);
  });
});

test('each mounted disk is trimmed once', async () => {
  const fake = fakeHost();
  fake.answer = () => ({ code: 0, out: '/p/sara: 3 GiB trimmed' });
  const base = fake.cfg.agents[0];
  if (!base) throw new Error('no agent');
  const agents = ['/p/sara', '/p/sara', '/p/omar', ''].map((u, i) => ({ ...base, id: `a${i}`, storage_unit: u }));
  const trimmed = await Effect.runPromise(
    parts(fake.host).tidy.trim({ agents }, false, (p) => Effect.succeed(p === '/p/sara')),
  );
  expect(trimmed).toEqual(['/p/sara: 3 GiB trimmed']);
  expect(fake.calls.map((c) => c.cmd)).toEqual([['fstrim', '-v', '/p/sara']]);
});

test('a cleanup that freed under 10 GiB asks for no WSL disk compaction and trims nothing more', async () => {
  const fake = fakeHost();
  expect(await Effect.runPromise(parts(fake.host).tidy.compact(9 * 2 ** 30))).toBe('');
  expect(fake.calls).toEqual([]);
});

test('a fixed WSL disk is never asked to compact, however much a cleanup freed', async () => {
  const fake = fakeHost();
  fake.cfg.wsl_autostart = true;
  fake.cfg.wsl_disk_type = 'fixed';
  expect(await Effect.runPromise(parts(fake.host).tidy.compact(50 * 2 ** 30))).toBe('');
  expect(fake.calls).toEqual([]);
});

describe('session scratch, temporary folders and Docker in a run', () => {
  const scratched: CleanupItem = {
    kind: 'files',
    agent: 'host',
    name: '14 scratch folders of finished sessions',
    outcome: 'cleaned',
    why: 'untouched 2 days',
    bytes: 13 * 10 ** 9,
  };
  const temp: CleanupItem = { kind: 'temp', agent: '', name: '3 folders', outcome: 'cleaned', why: '', bytes: 2e9 };
  const docker: CleanupItem = {
    kind: 'docker',
    agent: '',
    name: 'build cache',
    outcome: 'cleaned',
    why: '',
    bytes: 4e9,
  };

  test('a run reports one line per kind with its size, and counts it in what it freed', async () => {
    const { host } = fakeHost();
    const cleanup = CleanupService.make(
      host,
      {
        tidy: () => Effect.succeed({ lines: [], freed: 0, items: [] }),
        trim: () => Effect.succeed([]),
        compact: () => Effect.succeed(''),
      },
      { pruneTrees: () => Effect.succeed([]), tidy: () => Effect.succeed([]) },
      { ...CleanupLeftoversService.make(host), all: () => Effect.succeed([temp, docker]) },
      CleanupLogService.make(host),
      { ...NO_SCRATCH, host: () => Effect.succeed([scratched]) },
    );
    const real = await Effect.runPromise(cleanup.run(false));
    expect(real.report).toEqual([
      'host agent: removed 14 scratch folders of finished sessions (13.0 GB)',
      'host: temporary folders: removed 3 folders (2.0 GB)',
      'host: Docker: removed build cache (4.0 GB)',
      'stopped or removed 1 leftovers',
    ]);
    expect(real.freed).toBe(19 * 10 ** 9);
    const dry = await Effect.runPromise(cleanup.run(true));
    expect(dry.report[0]).toBe('host agent: would remove 14 scratch folders of finished sessions (13.0 GB)');
  });

  test("an agent's own scratch is cleared with its caches and reported under its name", async () => {
    const fake = fakeHost();
    const sara = fake.cfg.agents[0];
    if (!sara) throw new Error('no agent');
    fake.answer = (cmd) => {
      const line = cmd.join(' ');
      if (line.startsWith('docker ps -q')) return { code: 0, out: 'c1' };
      if (line.endsWith('/api/t3/worktrees')) return worktreesAnswer({});
      if (line.includes('agent-worktree-remove')) return { code: 0, out: 'removed 0 worktrees: none' };
      return { code: 0, out: '' };
    };
    const asked: [string, string, boolean][] = [];
    const scratch: CleanupScratch = {
      ...NO_SCRATCH,
      agent: (agent, cid, dry) => {
        asked.push([agent, cid, dry]);
        return Effect.succeed([{ ...scratched, agent }]);
      },
    };
    const { tidy } = parts(fake.host, { scratch });
    const got = await Effect.runPromise(tidy.tidy(sara, false));
    expect(asked).toEqual([['sara', 'c1', false]]);
    expect(got.lines).toContain('sara: removed 14 scratch folders of finished sessions (13.0 GB)');
    expect(got.items.some((i) => i.agent === 'sara' && i.name === scratched.name)).toBe(true);
  });
});

test("the cleanup reports on the hub's event feed in the same shape", async () => {
  const { host } = fakeHost();
  const cleanup = CleanupService.make(
    host,
    {
      tidy: () => Effect.succeed({ lines: ['sara: removed 2 worktrees'], freed: 2 * 10 ** 9, items: [] }),
      trim: () => Effect.succeed(['/p/sara: 1 GiB trimmed']),
      compact: () => Effect.succeed(''),
    },
    { pruneTrees: () => Effect.succeed([]), tidy: () => Effect.succeed([]) },
    { ...CleanupLeftoversService.make(host), all: () => Effect.succeed([]) },
    CleanupLogService.make(host),
    NO_SCRATCH,
  );
  const result = await Effect.runPromise(cleanup.run(false));
  expect(result.freed).toBe(4 * 10 ** 9);
  const lines = readFileSync(join(host.paths.watch, 'events.jsonl'), 'utf8').trim().split('\n');
  const line = JSON.parse(lines.at(-1) ?? '{}') as Record<string, unknown>;
  expect(Object.keys(line).sort()).toEqual(['at', 'detail', 'kind', 'ok', 'title']);
  expect(line).toMatchObject({
    kind: 'cleanup',
    ok: true,
    title: 'Cleanup freed 4.0 GB',
    detail: 'sara: removed 2 worktrees · sara: removed 2 worktrees · /p/sara: 1 GiB trimmed',
  });
  expect(Math.abs((line['at'] as number) - Date.now())).toBeLessThan(MINUTE_MS);
});

describe('the preview', () => {
  test("walks no folder to size it nor reads every package file; sizes come from the storage page's last scan", async () => {
    const fake = fakeHost();
    const sara = fake.cfg.agents[0];
    if (!sara) throw new Error('no agent');
    const old = Date.now() - 10 * DAY;
    const big = put(sara.path, 'home/old-work/app/node_modules/x/big.js', 'x'.repeat(8192), 10 * DAY);
    put(sara.path, 'workspace/a/node_modules/x/big.js', 'x'.repeat(8192), 10 * DAY); // a duplicate dedupe would find
    for (const dir of ['home/old-work/app/node_modules/x', 'home/old-work/app/node_modules', 'home/old-work/app'])
      stamped(join(sara.path, dir), old);
    stamped(join(sara.path, 'home/old-work'), old);
    const scanned = { agent: 'sara', path: 'home/old-work/app/node_modules', bytes: 5e8 };
    // usage.json keeps epoch seconds
    fake.host.store.dump('usage.json', { scan: { at: 1, took: 1, items: [scanned], units: {}, stored: true } });
    fake.answer = (cmd) => {
      const line = cmd.join(' ');
      if (line.startsWith('docker ps -q')) return { code: 0, out: 'c1' };
      if (line.endsWith('/api/t3/worktrees')) return worktreesAnswer({});
      if (line.includes('agent-worktree-remove')) return { code: 0, out: 'would remove 0 worktrees: none' };
      return { code: 0, out: '' };
    };
    const sized = mock(CleanupWalkService.make().removeTree);
    const shared = mock(() => Effect.succeed<[number, number]>([0, 0]));
    const steps: string[] = [];
    {
      const real = parts(fake.host);
      const { scan, tidy } = parts(fake.host, {
        walk: { ...CleanupWalkService.make(), removeTree: sized },
        dedupe: { ...real.dedupe, dedupe: shared },
      });
      const got = await Effect.runPromise(tidy.tidy(sara, true, (s) => steps.push(s)));
      expect(sized).not.toHaveBeenCalled();
      expect(shared).not.toHaveBeenCalled();
      expect(got.items.filter((i) => i.kind === 'files').map((i) => [i.name, i.outcome, i.bytes])).toEqual([
        ['1 node_modules and Python environments', 'cleaned', 5e8],
        ['identical package files', 'skipped', 0],
      ]);
      expect(steps).toContain("Checking sara's processes…");
      expect(steps).toContain("Checking sara's worktrees…");
      expect(existsSync(big)).toBe(true);
      await Effect.runPromise(scan.clear(sara.path, [join(sara.path, 'workspace/a')], false)); // the spy sees a real run's walk
      expect(sized).toHaveBeenCalledTimes(1);
      // nothing real happened: no prune, no cache clearing
      expect(fake.calls.some((c) => c.cmd.join(' ').includes('prune'))).toBe(false);
      expect(fake.calls.filter((c) => c.cmd.at(-1)?.endsWith('/api/t3/worktrees'))).toHaveLength(1);
    }
  });

  test('agents are tidied two at a time, and those sharing a disk one after another on a real run', async () => {
    const fake = fakeHost();
    const base = fake.cfg.agents[0];
    if (!base) throw new Error('no agent');
    fake.cfg.agents = ['a', 'b', 'c', 'd'].map((id, i) => ({ ...base, id, storage_unit: i < 2 ? '/pool' : '' }));
    const running = new Set<string>();
    let most = 0;
    let together = false; // a and b at once
    const cleanup = CleanupService.make(
      fake.host,
      {
        tidy: (a) =>
          Effect.gen(function* tidying() {
            running.add(a.id);
            most = Math.max(most, running.size);
            together ||= running.has('a') && running.has('b');
            yield* Effect.sleep(10);
            running.delete(a.id);
            return { lines: [`${a.id}: done`], freed: 1, items: [] };
          }),
        trim: () => Effect.succeed([]),
        compact: () => Effect.succeed(''),
      },
      { pruneTrees: () => Effect.succeed([]), tidy: () => Effect.succeed([]) },
      { ...CleanupLeftoversService.make(fake.host), all: () => Effect.succeed([]) },
      CleanupLogService.make(fake.host),
      NO_SCRATCH,
    );
    const dry = await Effect.runPromise(cleanup.run(true));
    expect([most, together]).toEqual([2, true]);
    expect(dry.report).toEqual(['a: done', 'b: done', 'c: done', 'd: done']); // in the cluster's order
    [most, together] = [0, false];
    await Effect.runPromise(cleanup.run(false));
    expect([most, together]).toEqual([2, false]); // a and b share /pool: one after the other
  });
});

test('only scratch projects left alone lose their rebuildable folders', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scratch-'));
  const now = Date.now();
  for (const [project, when] of [
    ['old-work', now - 10 * DAY],
    ['weekly', now - 3 * DAY],
    ['new-work', now],
  ] as const) {
    for (const sub of ['app/node_modules/x', 'venv/lib', '.venv-kokoro/lib', 'src', 'notes/venv'])
      mkdirSync(join(root, 'home', project, sub), { recursive: true });
    write(join(root, 'home', project, 'app/node_modules/x/big.js'), 'x'.repeat(5000));
    for (const env of ['venv', '.venv-kokoro'])
      write(join(root, 'home', project, env, 'pyvenv.cfg'), 'home = /usr/bin'); // any name
    write(join(root, 'home', project, 'notes/venv/how-we-set-it-up.md'), 'x'); // just a folder named venv
    write(join(root, 'home', project, 'src/main.py'), 'print(1)');
    const touch = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) touch(p);
        stamped(p, when);
      }
    };
    touch(join(root, 'home', project));
    stamped(join(root, 'home', project), when);
  }
  mkdirSync(join(root, 'home/.cache/node_modules'), { recursive: true }); // tool folders are not scratch projects
  const built = ['app/node_modules', 'venv', '.venv-kokoro'];
  const [dry, guessed] = await clearBuilds(root, SCRATCH_DAYS, true);
  const [full] = await clearBuilds(root, SCRATCH_FULL_DAYS, true);
  const rel = (ps: string[]): string[] => ps.map((p) => relative(root, p)).sort();
  expect(rel(dry)).toEqual(built.map((b) => `home/old-work/${b}`).sort());
  // storage filling up: the weekly project's go too
  expect(rel(full)).toEqual(['old-work', 'weekly'].flatMap((p) => built.map((b) => `home/${p}/${b}`)).sort());
  expect(guessed).toBe(0); // a dry run doesn't walk the folders to size them
  expect(existsSync(join(root, 'home/old-work/venv'))).toBe(true);
  const [, size] = await clearBuilds(root);
  expect(size).toBeGreaterThan(0);
  expect(existsSync(join(root, 'home/old-work/.venv-kokoro'))).toBe(false);
  expect(existsSync(join(root, 'home/old-work/notes/venv/how-we-set-it-up.md'))).toBe(true);
  expect(existsSync(join(root, 'home/old-work/src/main.py'))).toBe(true);
  expect(existsSync(join(root, 'home/weekly/.venv-kokoro'))).toBe(true);
  expect(existsSync(join(root, 'home/new-work/venv'))).toBe(true);
});

test('old unused Docker volumes go; new and unreadable ones stay', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'vol-'));
  const removed = join(tmp, 'removed');
  const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const [old, fresh] = [iso(Date.now() - 5 * DAY), iso(Date.now())];
  writeFileSync(
    join(tmp, 'docker'),
    '#!/bin/sh\ncase "$1 $2" in\n' +
      '  "volume ls") printf "old_db\\nnew_db\\nodd_db\\n" ;;\n' +
      `  "volume inspect") case "$5" in old_db) echo ${old} ;; new_db) echo ${fresh} ;; *) exit 1 ;; esac ;;\n` +
      `  "volume rm") echo "$3" >> ${removed} ;;\n` +
      'esac\n',
  );
  chmodSync(join(tmp, 'docker'), 0o755);
  const out = Bun.spawnSync(['sh', '-c', DOCKER_PRUNE], {
    env: { ...process.env, PATH: `${tmp}:${process.env['PATH'] ?? ''}` },
  });
  expect(out.exitCode).toBe(0);
  expect(readFileSync(removed, 'utf8').split(/\s+/).filter(Boolean)).toEqual(['old_db']);
  expect(out.stdout.toString()).toContain('removed 1 unused volumes older than a day');
});

// The agent image's script the janitor feeds (stays a shell script); its tests came with the host's.
const REMOVE_WORKTREES = join(REPO, 'image', 'agent-worktree-remove');
const hasGit = Bun.which('git') !== null && existsSync(REMOVE_WORKTREES);

describe.skipIf(!hasGit)('worktree notice (image/agent-worktree-remove)', () => {
  const ident = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };
  function git(args: string[], cwd: string, date?: string): string {
    const env = { ...process.env, ...ident, ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}) };
    const p = Bun.spawnSync(['git', ...args], { cwd, env });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  }
  function remove(input: string, env: Record<string, string>): string {
    const p = Bun.spawnSync(['bash', REMOVE_WORKTREES], {
      stdin: Buffer.from(input),
      env: { ...process.env, ...ident, DRY: '', ...env },
    });
    if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    return p.stdout.toString();
  }

  test('unsaved work is kept until the notice ends, then saved and removed', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'wtn-'));
    const old = Date.now() - 10 * DAY;
    const date = `${Math.floor(old / SECOND_MS)} +0000`; // git's own dates are epoch seconds
    const repo = join(tmp, 'repo');
    git(['init', '-q', '--bare', join(tmp, 'origin.git')], tmp);
    git(['clone', '-q', join(tmp, 'origin.git'), repo], tmp);
    git(['commit', '-q', '--allow-empty', '-m', 'base'], repo, date);
    git(['push', '-q', 'origin', 'HEAD'], repo, date);
    const trees: Record<string, string> = {};
    for (const name of ['clean', 'stale', 'fresh', 'unborn']) {
      trees[name] = join(tmp, 'wt', name);
      git(['worktree', 'add', '-q', '-b', name, trees[name]], repo, date);
    }
    git(['symbolic-ref', 'HEAD', 'refs/heads/never-made'], trees['unborn'] ?? '', date); // no commit checked out
    for (const [name, when] of [
      ['stale', old],
      ['fresh', Date.now()],
    ] as const) {
      const path = join(trees[name] ?? '', 'notes.txt');
      writeFileSync(path, name);
      stamped(path, when);
    }
    const out = remove(
      Object.values(trees)
        .map((t) => `${t}\n`)
        .join(''),
      { NOTICE_DAYS: '7' },
    );
    for (const gone of ['clean', 'stale', 'unborn']) expect(existsSync(trees[gone] ?? '')).toBe(false);
    expect(out).toContain('unborn (no commit)');
    expect(existsSync(trees['fresh'] ?? '')).toBe(true);
    expect(out).toContain('fresh (1 uncommitted; removed ');
    const ref = `refs/agentlab/removed/${(trees['stale'] ?? '').replaceAll('/', '-')}`;
    expect(out).toContain(`saved as ${ref}`);
    expect(git(['show', `${ref}:notes.txt`], repo)).toBe('stale');
  });

  test('a worktree its repository forgot has its files saved, then goes, only under the worktrees folder', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'wtn-'));
    const repo = join(tmp, 'repo');
    git(['init', '-q', repo], tmp);
    writeFileSync(join(repo, '.gitignore'), 'build/\nnode_modules/\n');
    git(['add', '.gitignore'], repo);
    git(['commit', '-q', '-m', 'base'], repo);
    const wt = join(tmp, 'wt', 'lost');
    git(['worktree', 'add', '-q', '--detach', wt], repo);
    rmSync(join(repo, '.git/worktrees/lost'), { recursive: true }); // the repository forgets it
    write(join(wt, 'notes.txt'), 'unsaved work');
    write(join(wt, 'build/out.bin'), 'rebuildable');
    write(join(wt, 'node_modules/x/i.js'), 'dependency');
    expect(remove(`${wt}\n`, {})).toContain('broken, outside'); // never deletes outside the worktrees folder
    expect(existsSync(wt)).toBe(true);
    expect(remove(`${wt}\n`, { WORKTREES: join(tmp, 'wt') })).toContain(
      'lost (broken: its files saved as refs/agentlab/removed/lost)',
    );
    expect(existsSync(wt)).toBe(false);
    const saved = git(['ls-tree', '-r', '--name-only', 'refs/agentlab/removed/lost'], repo)
      .split(/\s+/)
      .filter(Boolean);
    expect(saved.sort()).toEqual(['.gitignore', 'notes.txt']); // not what .gitignore or node_modules hold
    expect(git(['show', 'refs/agentlab/removed/lost:notes.txt'], repo)).toBe('unsaved work');
  });

  test('discard drops a worktree at once and keeps nothing', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'wtn-'));
    const repo = join(tmp, 'repo');
    git(['init', '-q', repo], tmp);
    git(['commit', '-q', '--allow-empty', '-m', 'base'], repo);
    const wt = join(tmp, 'wt', 'review');
    git(['worktree', 'add', '-q', '--detach', wt], repo);
    git(['commit', '-q', '--allow-empty', '-m', 'on no remote'], wt);
    writeFileSync(join(wt, 'scratch.txt'), 'x');
    const out = remove(`${wt}\n`, { DISCARD: '1' });
    expect(existsSync(wt)).toBe(false);
    expect(out).toContain('removed 1 worktrees:');
    expect(git(['for-each-ref', 'refs/agentlab'], repo)).toBe('');
  });
});

describe('links an agent planted', () => {
  const now = Date.now();
  const made: string[] = [];
  afterAll(() => {
    for (const d of made) rmSync(d, { recursive: true, force: true });
  });
  // An agent's folder and a folder outside it (a host's or another agent's), each with an old file.
  const setup = (): { root: string; outside: string; bait: string } => {
    const top = mkdtempSync(join(tmpdir(), 'links-'));
    made.push(top);
    const outside = join(top, 'outside');
    const bait = put(outside, 'projects/-x/keep.jsonl', 'x'.repeat(4096), 90 * DAY);
    put(outside, 'node_modules/x/keep.js', 'x'.repeat(4096), 90 * DAY);
    const root = join(top, 'agent');
    mkdirSync(join(root, 'home'), { recursive: true });
    mkdirSync(join(root, 'workspace'), { recursive: true });
    return { root, outside, bait };
  };

  test('a symlinked .claude is not walked, and nothing through it is removed', async () => {
    const { root, outside, bait } = setup();
    symlinkSync(outside, join(root, 'home/.claude'));
    expect(await oldTranscripts(root, now)).toEqual([]);
    await clear(root, [join(root, 'home/.claude/projects/-x/keep.jsonl')], false);
    expect(existsSync(bait)).toBe(true);
  });

  test('a symlinked .turbo/cache is not walked, and nothing through it is removed', async () => {
    const { root, outside } = setup();
    mkdirSync(join(root, 'workspace/app/.turbo'), { recursive: true });
    symlinkSync(outside, join(root, 'workspace/app/.turbo/cache'));
    expect(await turboEntries(root, now, 0)).toEqual([]);
    await clear(root, [join(root, 'workspace/app/.turbo/cache/node_modules')], false);
    expect(readdirSync(outside).sort()).toEqual(['node_modules', 'projects']);
  });

  test('a folder swapped for a link after the scratch builds were found is not removed through', async () => {
    const { root, outside } = setup();
    put(root, 'home/old/node_modules/x/big.js', 'x'.repeat(8192), 30 * DAY);
    for (const d of ['home/old/node_modules/x', 'home/old/node_modules', 'home/old'])
      stamped(join(root, d), now - 30 * DAY);
    const found = await staleBuilds(root, now);
    expect(found).toEqual([join(root, 'home/old/node_modules')]);
    replaceFile(join(root, 'home/old'), join(root, 'home/moved'));
    symlinkSync(outside, join(root, 'home/old'));
    expect((await clear(root, found, false))[1]).toBe(0);
    expect(existsSync(join(outside, 'node_modules/x/keep.js'))).toBe(true);
  });

  test('a link inside a folder being removed is removed, not followed', async () => {
    const { root, outside } = setup();
    put(root, 'home/old/node_modules/x/big.js', 'x'.repeat(8192), 30 * DAY);
    symlinkSync(outside, join(root, 'home/old/node_modules/x/out'));
    await clear(root, [join(root, 'home/old/node_modules')], false);
    expect(existsSync(join(root, 'home/old/node_modules'))).toBe(false);
    expect(existsSync(join(outside, 'node_modules/x/keep.js'))).toBe(true);
  });

  test("dedupe never replaces a file it reaches through a link (another agent's)", async () => {
    const { root, outside } = setup();
    const tops = [join(root, 'workspace')];
    const kept = put(root, 'workspace/a/node_modules/x/big.js', 'x'.repeat(8192), 2 * DAY);
    const theirs = put(outside, 'b/node_modules/x/big.js', 'x'.repeat(8192), 2 * DAY);
    const before = ino(theirs);
    // find listed workspace/b/node_modules/x/big.js; since then `b` became a link to the other agent's folder
    symlinkSync(join(outside, 'b'), join(root, 'workspace/b'));
    const via = join(root, 'workspace/b/node_modules/x/big.js');
    expect(await share(tops, kept, String(ino(kept)), via, String(before))).toBe(false);
    expect(ino(theirs)).toBe(before);
    expect(readdirSync(join(outside, 'b/node_modules/x'))).toEqual(['big.js']);
  });

  test('dedupe never links a file it reaches through a link into the agent', async () => {
    const { root, outside } = setup();
    const tops = [join(root, 'workspace')];
    const host = put(outside, 'secret/big.js', 'x'.repeat(8192), 2 * DAY);
    const mine = put(root, 'workspace/a/node_modules/x/big.js', 'x'.repeat(8192), 2 * DAY);
    symlinkSync(join(outside, 'secret'), join(root, 'workspace/s'));
    const via = join(root, 'workspace/s/big.js');
    expect(await share(tops, via, String(ino(host)), mine, String(ino(mine)))).toBe(false);
    expect(ino(mine)).not.toBe(ino(host));
    expect(statSync(host).nlink).toBe(1);
  });
});
