// The code index job on real git repositories, with codebase-memory-mcp played by a fake runner.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Queue } from 'bullmq';
import { Effect } from 'effect';
import { connection, handle, obliterateAll, queueOf, workerOf } from '@agentlab/platform/queue';
import { HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import * as codeindex from '#backend/src/features/code-index/utils/codeindex.ts';
import * as job from '#backend/src/features/code-index/utils/job.ts';
import type { Ctx } from '#backend/src/core/agent-ctx.ts';
import { CODE_INDEX, codeIndex, CodeIndexJobs } from '#backend/src/features/code-index/jobs.ts';
import { realShell } from '#backend/src/core/shell.ts';
import { testCtx, until } from '#tests/support/accounts/agent.ts';
import { writeProjects, type FixtureProject } from '#tests/support/accounts/t3-fixture.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
afterEach(() => {
  codeindex.forgetVersions();
});

function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'code-index-')));
  dirs.push(d);
  return d;
}

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(['git', '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

// A repository with one commit, and a context whose commands really run (git) at a fixed clock.
function setup(): { ctx: Ctx & { clock: number }; repo: string } {
  const repo = join(tmp(), 'shop');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'app.ts'), 'export const a = 1;\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  const base = testCtx();
  const ctx = { ...base, sh: realShell, clock: 1_800_000_000_000 };
  ctx.now = () => ctx.clock;
  return { ctx, repo };
}

// codebase-memory-mcp as the job sees it: it writes its index in the agent's home, and whatever else `extra` says.
function fake(ctx: Ctx, ran: string[][], extra: (repo: string) => void = () => undefined): job.Runner {
  return (argv) => {
    ran.push(argv);
    const repo = argv.at(-1) ?? '';
    const db = join(codeindex.cacheDir(ctx), `${codeindex.projectName(repo)}.db`);
    mkdirSync(dirname(db), { recursive: true });
    writeFileSync(db, 'db');
    writeFileSync(`${db}-wal`, 'wal');
    extra(repo);
    return Promise.resolve({ code: 0, out: '' });
  };
}

const never = new AbortController().signal;
const status = (repo: string) => git(repo, 'status', '--porcelain', '--untracked-files=all');

describe('indexing a repository', () => {
  test('the first run builds the index outside the repository: nothing reaches git status or its ignore files', async () => {
    const { ctx, repo } = setup();
    const exclude = readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8');
    const ran: string[][] = [];
    expect(await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, ran))).toBe('indexed');
    expect(ran).toEqual([['cli', '--quiet', 'index_repository', '--repo-path', repo]]);
    expect(status(repo)).toBe('');
    expect(readdirSync(repo).toSorted()).toEqual(['.git', 'app.ts']);
    expect(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8')).toBe(exclude);
    expect(job.hasIndex(ctx, repo)).toBe(true);
    expect(job.indexed(ctx)[repo]?.ok).toBe(true);
  });

  test('a run that leaves a file of its own in the repository fails, and is not retried at the same state', async () => {
    const { ctx, repo } = setup();
    const leak = fake(ctx, [], (r) => {
      writeFileSync(join(r, 'AGENTS.md'), 'its block');
      writeFileSync(join(r, '.mcp.json'), '{}');
    });
    // the job itself never fails: the repository keeps why
    const failed = (runner: job.Runner, why: job.IndexData['why']) => job.runIndex(ctx, { repo, why }, never, runner);
    expect(await failed(leak, 'first')).toBe('failed: the code index wrote into the repository: .mcp.json, AGENTS.md');
    expect(job.indexed(ctx)[repo]?.ok).toBe(false);
    expect(job.indexed(ctx)[repo]?.error).toBe('the code index wrote into the repository: .mcp.json, AGENTS.md');
    t3(ctx, [{ id: 'p1', root: repo, ended: iso(ctx.clock + SECOND_MS) }]);
    ctx.clock += job.DEBOUNCE_MS + MINUTE_MS;
    expect(await job.due(ctx)).toEqual([]); // not again at the same state, even after a turn
    // its graph file, written only with persistence, counts too
    rmSync(join(repo, 'AGENTS.md'));
    rmSync(join(repo, '.mcp.json'));
    writeFileSync(join(repo, 'app.ts'), 'export const a = 2;\n');
    const graph = fake(ctx, [], (r) => {
      mkdirSync(join(r, '.codebase-memory'));
      writeFileSync(join(r, '.codebase-memory', 'graph.db.zst'), 'x');
    });
    expect(await failed(graph, 'changed')).toContain(': .codebase-memory/graph.db.zst');
  });

  test("the agent's own new files are no leak", async () => {
    const { ctx, repo } = setup();
    writeFileSync(join(repo, 'AGENTS.md'), 'the agent wrote this before');
    expect(await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, []))).toBe('indexed');
    expect(status(repo)).toBe('?? AGENTS.md\n');
  });

  test('an update is the same call, and an unchanged repository is not run at all', async () => {
    const { ctx, repo } = setup();
    const ran: string[][] = [];
    await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, ran));
    expect(await job.runIndex(ctx, { repo, why: 'changed' }, never, fake(ctx, ran))).toBe('already up to date');
    writeFileSync(join(repo, 'app.ts'), 'export const a = 3;\n');
    expect(await job.runIndex(ctx, { repo, why: 'changed' }, never, fake(ctx, ran))).toBe('updated');
    git(repo, 'commit', '-qam', 'third');
    await job.runIndex(ctx, { repo, why: 'nightly' }, never, fake(ctx, ran));
    expect(ran).toEqual(Array.from({ length: 3 }, () => job.indexArgs(repo)));
  });

  test('a build killed at its memory ceiling fails on its own, its line says so, and only the nightly run retries', async () => {
    const { ctx, repo } = setup();
    const big = join(dirname(repo), 'django');
    const blog = join(dirname(repo), 'blog');
    git(repo, 'clone', '-q', repo, big);
    git(repo, 'clone', '-q', repo, blog);
    t3(ctx, [
      { id: 'p1', root: repo },
      { id: 'p2', root: big },
      { id: 'p3', root: blog },
    ]);
    const oom: job.Runner = async (...args) => ({
      ...(await fake(ctx, [])(...args)),
      code: 137,
      oom: true,
      out: 'killed',
    });
    const outcome = await job.runIndex(ctx, { repo: big, why: 'first' }, never, oom);
    expect(outcome).toBe('codebase-memory-mcp killed; the nightly run tries again');
    expect(job.indexed(ctx)[big]?.oom).toBe(job.memoryCeilingMb());
    await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, []));
    const shown = await job.status(ctx, undefined);
    expect([shown.detail, shown.updated]).toEqual(['shop indexed', ctx.now()]);
    expect(shown.notIndexed).toEqual([{ name: 'django', why: job.OUT_OF_MEMORY }]);
    ctx.clock += MINUTE_MS;
    await job.runIndex(ctx, { repo: blog, why: 'first' }, never, fake(ctx, []));
    const two = await job.status(ctx, undefined);
    expect([two.detail, two.updated]).toEqual(['2 projects indexed', ctx.now()]);
    t3(ctx, [{ id: 'p2', root: big, ended: iso(ctx.clock + SECOND_MS) }]);
    ctx.clock += job.DEBOUNCE_MS + MINUTE_MS;
    writeFileSync(join(big, 'app.ts'), 'export const a = 9;\n');
    expect(await job.due(ctx)).toEqual([]); // not after a turn, even changed
    expect(await job.due(ctx, true)).toEqual([{ repo: big, why: 'nightly' }]);
  });

  test('one that ran out of memory under a lower ceiling (or before the ceiling was kept) is tried again at once', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo }]);
    const ver = await codeindex.version(ctx);
    const write = (entry: object) => {
      mkdirSync(dirname(ctx.paths.codeIndex), { recursive: true });
      writeFileSync(ctx.paths.codeIndex, JSON.stringify({ [repo]: { fingerprint: 'x', atMs: ctx.clock, ...entry } }));
    };
    write({ ok: false, oom: true, version: ver }); // as written before: the 2560 MB ceiling of then
    expect(job.indexed(ctx)[repo]?.oom).toBe(2560);
    write({ ok: false, oom: job.memoryCeilingMb() - 1, version: ver });
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
    write({ ok: false, oom: job.memoryCeilingMb(), version: ver });
    expect(await job.due(ctx)).toEqual([]);
  });

  test('a repository indexed by the program before (repowise) is built again at once', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo }]);
    const now = await job.fingerprint(ctx, repo);
    mkdirSync(dirname(ctx.paths.codeIndex), { recursive: true });
    writeFileSync(ctx.paths.codeIndex, JSON.stringify({ [repo]: { fingerprint: now, atMs: ctx.clock, ok: true } }));
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
  });

  test('a file written before the times were ms keeps `at` in seconds: read as `atMs`, written so on the next run', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo }]);
    mkdirSync(dirname(ctx.paths.codeIndex), { recursive: true });
    writeFileSync(
      ctx.paths.codeIndex,
      JSON.stringify({ [repo]: { fingerprint: 'x', at: ctx.clock / SECOND_MS + 0.5, ok: true } }),
    );
    expect(job.indexed(ctx)[repo]?.atMs).toBe(ctx.clock + 500);
    await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, []));
    const written = JSON.parse(readFileSync(ctx.paths.codeIndex, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(written[repo]).toMatchObject({ atMs: ctx.clock });
    expect(written[repo]).not.toHaveProperty('at');
  });

  test('a failed repository is tried again at once under a new version, and anything unexpected is kept, never thrown', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo }]);
    const broken: job.Runner = () => Promise.reject(new Error('disk full'));
    expect(await job.runIndex(ctx, { repo, why: 'first' }, never, broken)).toBe('failed: disk full');
    expect(job.indexed(ctx)[repo]?.error).toBe('disk full');
    expect(await job.due(ctx)).toEqual([]); // the same version, the same state: not again
    expect((await job.status(ctx, undefined)).notIndexed).toEqual([
      { name: 'shop', why: 'disk full; tries again once it changes' },
    ]);
    writeFileSync(ctx.env.codebaseMemory, '#!/bin/sh\necho "codebase-memory-mcp 0.13.0"\n', { mode: 0o755 });
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
  });

  test('a build the program aborted before publishing keeps the previous index and is tried again, never shown as failed', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo, ended: iso(ctx.clock) }]);
    await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, []));
    const built = job.indexed(ctx)[repo];
    const aborts: job.Runner = () =>
      Promise.resolve({
        code: 1,
        out: '',
        stdout: JSON.stringify({ project: 'shop', status: job.ABORTED, hint: 'Indexing aborted before publication' }),
      });
    const abort = () => job.runIndex(ctx, { repo, why: 'changed' }, never, aborts);
    writeFileSync(join(repo, 'app.ts'), 'export const a = 2;\n');
    ctx.clock += job.DEBOUNCE_MS + MINUTE_MS;
    expect(await abort()).toStartWith('aborted, the previous index is kept');
    expect(job.indexed(ctx)[repo]).toMatchObject({ fingerprint: built?.fingerprint, ok: true, aborted: 1 });
    expect((await job.health(ctx, undefined)).attention).toBeNull();
    expect((await job.status(ctx, undefined)).notIndexed).toEqual([]);
    // tried again after the debounce, with no new chat turn; not before
    expect(await job.due(ctx)).toEqual([]);
    ctx.clock += job.DEBOUNCE_MS;
    expect(await job.due(ctx)).toEqual([{ repo, why: 'changed' }]);
    expect(await abort()).toStartWith('aborted');
    expect(job.indexed(ctx)[repo]?.aborted).toBe(2);
    // the third in a row is a failure like any other, kept at the state it left
    expect(await abort()).toStartWith(
      `failed: codebase-memory-mcp aborted ${job.ABORTS_BEFORE_FAILURE} builds in a row`,
    );
    expect(job.indexed(ctx)[repo]).toMatchObject({ ok: false });
    expect(job.indexed(ctx)[repo]).not.toHaveProperty('aborted');
    expect((await job.status(ctx, undefined)).notIndexed).toHaveLength(1);
    // a later run that works clears it
    expect(await job.runIndex(ctx, { repo, why: 'changed' }, never, fake(ctx, []))).toBe('updated');
    expect(job.indexed(ctx)[repo]).toMatchObject({ ok: true });
  });

  test('a first build the program aborted is not shown as failed, and is tried again after the debounce', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo }]);
    const aborts: job.Runner = () => Promise.resolve({ code: 1, out: '', stdout: `{"status":"${job.ABORTED}"}` });
    expect(await job.runIndex(ctx, { repo, why: 'first' }, never, aborts)).toStartWith('aborted');
    expect((await job.status(ctx, undefined)).notIndexed).toEqual([]);
    expect((await job.health(ctx, undefined)).attention).toBeNull();
    expect(await job.due(ctx)).toEqual([]);
    ctx.clock += job.DEBOUNCE_MS;
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
  });

  test('another non-zero exit, or one whose output is no abort, is still a failure', async () => {
    const { ctx, repo } = setup();
    const ends =
      (stdout: string): job.Runner =>
      () =>
        Promise.resolve({ code: 1, out: 'boom', stdout });
    expect(await job.runIndex(ctx, { repo, why: 'first' }, never, ends('{"status":"error"}'))).toBe(
      'failed: codebase-memory-mcp ended with 1: boom',
    );
    expect(await job.runIndex(ctx, { repo, why: 'first' }, never, ends('not json'))).toStartWith('failed: ');
    expect(job.indexed(ctx)[repo]?.aborted).toBeUndefined();
  });

  test('the runner hands back what the program printed as its result', async () => {
    const runner = CodeIndexJobs.make(Effect.runPromise).spawnRunner(
      ['bash', '-c', `echo '{"status":"${job.ABORTED}"}'; echo oops >&2; exit 1`],
      () => ({ limitMs: 10_000, memoryMb: 2560 }),
    );
    const ran = await runner([], never);
    expect(ran.code).toBe(1);
    expect(ran.stdout).toBe(`{"status":"${job.ABORTED}"}\n`);
    expect(ran.out).toBe('oops');
  });

  test('a program that does not start pauses every build, with one line, until the setup changes', async () => {
    const { ctx, repo } = setup();
    t3(ctx, [{ id: 'p1', root: repo }]);
    const missing = CodeIndexJobs.make(Effect.runPromise).spawnRunner(
      ['/nowhere/agent-throttle-run', 'codebase-memory-mcp'],
      () => ({
        limitMs: 10_000,
        memoryMb: 2560,
      }),
    );
    const ran = await missing(['cli'], never);
    expect(ran.code).toBe(job.EXIT_MISSING);
    expect(await job.runIndex(ctx, { repo, why: 'first' }, never, missing)).toStartWith('paused: ');
    expect(job.indexed(ctx)[repo]).toBeUndefined(); // no repository's fault
    expect(await job.due(ctx, true)).toEqual([]);
    const shown = await job.status(ctx, undefined);
    expect([shown.detail, shown.notIndexed]).toEqual(['Indexing is paused', []]);
    expect(shown.paused).toContain('agentctl doctor');
    const health = await job.health(ctx, undefined);
    expect(health.attention?.title).toBe('code index paused');
    // no paths on a phone's line
    expect(health.attention?.detail).toBe('agent-throttle-run could not start; agentctl doctor says how to fix it');
    expect(health.paused).not.toBeNull();
    // a new version lifts it
    writeFileSync(ctx.env.codebaseMemory, '#!/bin/sh\necho "codebase-memory-mcp 0.13.0"\n', { mode: 0o755 });
    expect(await job.paused(ctx)).toBe('');
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
  });

  test('a missing or broken program reads plainly on a phone, without its path', async () => {
    const ctx = testCtx();
    ctx.env.codebaseMemory = join(tmp(), 'codebase-memory-mcp');
    expect(job.pausedLine(await codeindex.problem(ctx))).toBe(
      'the code index is missing; agentctl update reinstalls it',
    );
    expect(job.pausedLine('the code index (codebase-memory-mcp) at /x/codebase-memory-mcp does not start')).toBe(
      'the code index does not start; agentctl update reinstalls it',
    );
  });

  test("the agent's summary has counts and one thing to act on, never a project's name", async () => {
    const { ctx, repo } = setup();
    const big = join(dirname(repo), 'secret-project');
    git(repo, 'clone', '-q', repo, big);
    t3(ctx, [
      { id: 'p1', root: repo },
      { id: 'p2', root: big },
    ]);
    const quiet = await job.health(ctx, undefined);
    expect(quiet).toEqual({
      on: true,
      version: '0.12.1',
      projects: 2,
      indexed: 0,
      building: 0,
      queued: 0,
      notIndexed: 0,
      paused: null,
      attention: null,
    });
    await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, []));
    const oom: job.Runner = async (...args) => ({ ...(await fake(ctx, [])(...args)), code: 137, oom: true });
    await job.runIndex(ctx, { repo: big, why: 'first' }, never, oom);
    const health = await job.health(ctx, undefined);
    expect([health.indexed, health.notIndexed]).toEqual([1, 1]);
    expect(health.attention).toEqual({
      title: '1 project not indexed',
      detail: 'Open Sign-ins to see which and why',
    });
    expect(JSON.stringify(health)).not.toContain('secret-project');
    await codeindex.turn({ ...testCtx(), paths: ctx.paths }, false);
    expect((await job.health(ctx, undefined)).attention).toBeNull();
  });

  test('the memory watch kills a build over its ceiling, its processes outside its group too, and nothing else', async () => {
    const token = `escaped-${randomUUID()}`;
    const hungry = `const b = Buffer.alloc(${300 * 2 ** 20}, 1); await Bun.sleep(30_000); console.log(b.length, "${token}");`;
    // the worker starts in a session of its own, as codebase-memory-mcp's daemon does
    const runner = CodeIndexJobs.make(Effect.runPromise).spawnRunner(
      ['bash', '-c', `setsid ${process.execPath} -e '${hungry}' & wait`],
      () => ({
        limitMs: 20_000,
        memoryMb: 150,
        watchMs: 100,
      }),
    );
    const started = Date.now();
    const ran = await runner(['cli'], never);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(ran.oom).toBe(true);
    expect(ran.out).toContain('killed over its 150 MB memory ceiling');
    const left = await until(
      () => Promise.resolve(withArgs(token)),
      (pids) => pids.length === 0,
    );
    expect(left).toEqual([]);
  });

  test("the ceiling is 6 GB, or 40% of the agent's own memory limit when that is lower", () => {
    const cgroup = tmp();
    expect(job.memoryCeilingMb(join(cgroup, 'none'))).toBe(6144);
    writeFileSync(join(cgroup, 'memory.max'), 'max\n');
    expect(job.memoryCeilingMb(cgroup)).toBe(6144);
    writeFileSync(join(cgroup, 'memory.max'), `${4 * 2 ** 30}\n`);
    expect(job.memoryCeilingMb(cgroup)).toBe(1638);
    writeFileSync(join(cgroup, 'memory.max'), `${12 * 2 ** 30}\n`);
    expect(job.memoryCeilingMb(cgroup)).toBe(4915);
    writeFileSync(join(cgroup, 'memory.max'), `${24 * 2 ** 30}\n`);
    expect(job.memoryCeilingMb(cgroup)).toBe(6144);
  });

  test('an index still running at the time limit is stopped, and its line says so', async () => {
    const slow = CodeIndexJobs.make(Effect.runPromise).spawnRunner(['bash', '-c', 'sleep 30'], () => ({
      limitMs: 200,
      memoryMb: 2560,
    }));
    const started = Date.now();
    const ran = await slow(['cli'], never);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(ran.code).not.toBe(0);
    expect(ran.out).toContain('stopped after');
  });

  test('each build has a daemon of its own, never a chat’s', async () => {
    const out = join(tmp(), 'env');
    const runner = CodeIndexJobs.make(Effect.runPromise).spawnRunner(
      ['bash', '-c', `env > ${out}`],
      () => ({ limitMs: 10_000, memoryMb: 2560 }),
      {
        CBM_CACHE_DIR: '/home/agent/.cache/codebase-memory-mcp',
      },
    );
    expect((await runner([], never)).code).toBe(0);
    const env = readFileSync(out, 'utf8');
    const runtime = /^CBM_RUNTIME_DIR=(.+)$/m.exec(env)?.[1] ?? '';
    expect(runtime).toStartWith(tmpdir());
    expect(existsSync(runtime)).toBe(false); // removed after
    expect(env).toContain('CBM_CACHE_DIR=/home/agent/.cache/codebase-memory-mcp');
    expect(env).toMatch(new RegExp(`^${job.MARK}=`, 'm'));
  });

  test('nothing runs while the switch is off, nor in a worktree or a folder that is no repository', async () => {
    const { ctx, repo } = setup();
    const ran: string[][] = [];
    const tree = join(tmp(), 'tree');
    git(repo, 'worktree', 'add', '-q', tree);
    expect(await job.runIndex(ctx, { repo: tree, why: 'first' }, never, fake(ctx, ran))).toContain('main checkout');
    expect(await job.runIndex(ctx, { repo: tmp(), why: 'first' }, never, fake(ctx, ran))).toContain('main checkout');
    await codeindex.turn({ ...testCtx(), paths: ctx.paths }, false);
    expect(await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, ran))).toBe('the code index is off');
    expect(ran).toEqual([]);
    expect(job.hasIndex(ctx, repo)).toBe(false);
  });
});

// The processes whose command line holds `token`.
function withArgs(token: string): number[] {
  return readdirSync('/proc')
    .filter((d) => /^\d+$/.test(d))
    .filter((pid) => {
      try {
        return readFileSync(join('/proc', pid, 'cmdline'), 'utf8').includes(token);
      } catch {
        return false;
      }
    })
    .map(Number);
}

// T3's tables the job reads, with one project per repository.
function t3(ctx: Ctx, projects: FixtureProject[]): void {
  mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
  writeProjects(ctx.paths.t3Db, projects);
}

const iso = (ms: number) => new Date(ms).toISOString();

describe('which repositories are due', () => {
  test("new T3 projects' repositories, never deleted projects or folders without a repository", async () => {
    const { ctx, repo } = setup();
    const gone = setup().repo;
    t3(ctx, [
      { id: 'p1', root: repo },
      { id: 'p2', root: gone, deleted: true },
      { id: 'p3', root: tmp() },
      { id: 'p4', root: 'relative/path' },
    ]);
    expect(await job.due(ctx)).toEqual([{ repo, why: 'first' }]);
  });

  test('a changed repository after a chat turn ends, at most every ten minutes; nightly whenever it changed', async () => {
    const { ctx, repo } = setup();
    await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, []));
    const indexedAt = ctx.clock;
    writeFileSync(join(repo, 'app.ts'), 'export const a = 4;\n');
    t3(ctx, [{ id: 'p1', root: repo }]);
    ctx.clock = indexedAt + HOUR_MS;
    expect(await job.due(ctx)).toEqual([]); // changed, but no turn ended since
    expect(await job.due(ctx, true)).toEqual([{ repo, why: 'nightly' }]);
    ctx.clock = indexedAt + MINUTE_MS;
    t3(ctx, [{ id: 'p1', root: repo, ended: iso(indexedAt + 30 * SECOND_MS) }]);
    expect(await job.due(ctx)).toEqual([]); // too soon
    ctx.clock = indexedAt + job.DEBOUNCE_MS;
    expect(await job.due(ctx)).toEqual([{ repo, why: 'changed' }]);
    git(repo, 'checkout', '-q', 'app.ts'); // back as it was indexed
    expect(await job.due(ctx)).toEqual([]);
    await codeindex.turn({ ...testCtx(), paths: ctx.paths }, false);
    writeFileSync(join(repo, 'app.ts'), 'export const a = 5;\n');
    expect(await job.due(ctx, true)).toEqual([]);
  });

  test('without the program nothing is due and a job runs nothing', async () => {
    const { ctx, repo } = setup();
    ctx.env.codebaseMemory = join(tmp(), 'codebase-memory-mcp');
    t3(ctx, [{ id: 'p1', root: repo }]);
    expect(await job.due(ctx, true)).toEqual([]);
    const ran: string[][] = [];
    expect(await job.runIndex(ctx, { repo, why: 'first' }, never, fake(ctx, ran))).toContain('not installed');
    expect(ran).toEqual([]);
  });
});

describe('the lowest priority', () => {
  test('nice 19 and idle I/O; in an agent through the throttle broker, on the host agent without one', () => {
    expect(job.lowest('/opt/cbm', '/usr/local/bin/agent-throttle-run')).toEqual([
      '/usr/local/bin/agent-throttle-run',
      'codebase-memory-mcp',
      'ionice',
      '-c3',
      '/opt/cbm',
    ]);
    expect(job.lowest('/opt/cbm', null)).toEqual(['nice', '-n', '19', 'ionice', '-c3', '/opt/cbm']);
  });
});

const socket = process.env['AGENTLAB_TEST_QUEUE'];

describe.skipIf(!socket)('the code index queue', () => {
  let queue: Queue;

  beforeEach(async () => {
    queue = queueOf(CODE_INDEX, connection(socket));
    await obliterateAll(queue);
  });

  afterEach(async () => {
    await obliterateAll(queue);
    await queue.close();
  });

  test('a repository waiting for its index is not added twice; the nightly schedule is set once', async () => {
    await job.enqueue(queue, [{ repo: '/workspace/shop', why: 'first' }]);
    await job.enqueue(queue, [
      { repo: '/workspace/shop', why: 'changed' },
      { repo: '/workspace/blog', why: 'first' },
    ]);
    const waiting = (await queue.getJobs(['waiting'])).map((j) => codeIndex.schema.parse(j.data));
    expect(waiting.toSorted((a, b) => a.repo.localeCompare(b.repo))).toEqual([
      { repo: '/workspace/blog', why: 'first' },
      { repo: '/workspace/shop', why: 'first' },
    ]);
    await job.scheduleNightly(queue);
    await job.scheduleNightly(queue);
    const schedulers = await queue.getJobSchedulers();
    expect(schedulers.map((s) => s.pattern)).toEqual([job.NIGHTLY]);
  });

  test('at start the queue is cleared: old failed jobs go, and a repository held by an old job is queued again', async () => {
    // a job of before: failed and kept
    await queue.add(codeIndex.name, { repo: '/workspace/blog', why: 'first' }, { attempts: 1 });
    const worker = workerOf(
      CODE_INDEX,
      [
        handle(codeIndex, () => {
          throw new Error('Executable not found in $PATH');
        }),
      ],
      connection(socket),
    );
    try {
      await until(
        () => queue.getFailedCount(),
        (n) => n === 1,
      );
    } finally {
      await worker.close();
    }
    await job.enqueue(queue, [{ repo: '/workspace/shop', why: 'first' }]);
    await job.clearIndexQueue(queue);
    expect(await queue.getJobCounts('failed', 'waiting', 'delayed', 'active')).toEqual({
      failed: 0,
      waiting: 0,
      delayed: 0,
      active: 0,
    });
    await job.enqueue(queue, [{ repo: '/workspace/shop', why: 'first' }]);
    expect((await queue.getJobs(['waiting'])).map((j) => codeIndex.schema.parse(j.data).repo)).toEqual([
      '/workspace/shop',
    ]);
  });

  test('a job that fails anyway is not kept, and is not tried again', () => {
    expect(codeIndex.options).toMatchObject({ attempts: 1, removeOnFail: true });
  });

  test("the switch's line names the repository being indexed", async () => {
    const ctx = testCtx();
    expect((await job.status(ctx, queue)).detail).toContain('indexed in the background');
    let finish = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const worker = workerOf(
      CODE_INDEX,
      [
        handle(codeIndex, async () => {
          await held;
        }),
      ],
      connection(socket),
    );
    try {
      await job.enqueue(queue, [{ repo: '/workspace/shop', why: 'first' }]);
      const line = await until(
        async () => (await job.status(ctx, queue)).detail,
        (d) => d === 'Indexing shop',
      );
      expect(line).toBe('Indexing shop');
    } finally {
      finish();
      await worker.close();
    }
  });
});
