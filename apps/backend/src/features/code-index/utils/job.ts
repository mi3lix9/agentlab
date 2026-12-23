// Keeps the code index (codeindex.ts) current: one job per T3 project repository on the agent's `code-index` queue, one
// at a time, at the lowest priority (nice 19 and ionice idle; in an agent also the host broker's memory admission).
// A repository is indexed the first time it is seen, again after a chat turn ends in its project with the repository
// changed (at most every 10 minutes), and nightly. No watcher and no git hook: a resident process per agent costs RAM.
// Every repository is indexed, big ones too: a build over its memory ceiling (memoryCeilingMb) is killed on its own,
// never the agent, and that repository waits for the nightly run or a higher ceiling.
// The index never reaches a repository: codebase-memory-mcp keeps it in the agent's home (codeindex.cacheDir), and a
// run that leaves anything of its own in `git status` fails.
// A job never fails: what went wrong in a repository is kept with it (the Sign-ins page's rows, and one count in the
// agent's summary for the hub's Needs you), and a missing or broken program pauses every build until the setup changes.
// A build the program aborted before publishing (the previous index keeps serving) is no failure: it is tried again after
// DEBOUNCE_MS, and counts as one only after ABORTS_BEFORE_FAILURE in a row.
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { CodeIndexHealth } from '@agentlab/core/accounts';
import type { Queue } from 'bullmq';
import { add, obliterateAll } from '@agentlab/platform/queue';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import { isRecord } from '@agentlab/platform/utils/json';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { readNow } from '@agentlab/t3';
import { epochMs } from '@agentlab/t3/db';
import { projectsEnded } from '@agentlab/t3/db/chats';
import { z } from 'zod';
import { cacheDir, configure, on, problem, PROGRAM, projectName, version } from './codeindex.ts';
import type { Ctx } from '@/core/agent-ctx.ts';
import { readJsonLoose } from '@agentlab/platform/files';
import { fileText, folderNames, pathExists, removeTree, writeText } from '@/core/files.ts';
import { codeIndex, codeIndexNightly } from './defs.ts';
import { errorText, plural } from '@agentlab/platform/utils/text';
import { capitalize } from '@agentlab/core/text-rules';
import { short } from '@/core/utils/text.ts';

export const DEBOUNCE_MS = 10 * MINUTE_MS; // a repository is updated at most this often after chat turns
export const NIGHTLY = '30 3 * * *';
export const LOOP_MS = 60_000;
// a wedged index is stopped so it can't hold the queue (an 8,850-file monorepo takes under a minute on 2 CPUs)
export const RUN_LIMIT_MS = 45 * 60_000;
// a full build peaked at 240 MB on agentlab (1,160 files), 713 MB on an 8,850-file monorepo and 2.4 GB on vscode
// (22,336): room for those and bigger, on an agent whose limit allows it
export const MEMORY_CEILING_MB = 6144;
export const MEMORY_SHARE = 0.4; // of the agent's own memory limit, when that is lower
export const WATCH_MS = 2000;
export const OUT_OF_MEMORY = 'Ran out of memory while indexing; tries again tonight';
export const ABORTS_BEFORE_FAILURE = 3;
export const ABORTED = 'aborted_previous_preserved'; // the program's status for a build that changed nothing
export const EXIT_MISSING = 127; // a program that could not be started
export const MARK = 'AGENTLAB_CODE_INDEX_RUN'; // in the environment of every process one build starts
// What it could write into a repository: its graph file (only with persistence, which we never ask for) and the agent
// files its installer writes (which we never run).
const ITS_FILES = ['.codebase-memory/', 'CLAUDE.md', '.claude/', 'AGENTS.md', '.mcp.json', '.codex/'];

// An entry written before the times were ms has `at` in epoch seconds: it reads as `atMs`, and is written so next.
function legacyAt(input: unknown): unknown {
  if (!isRecord(input) || 'atMs' in input || typeof input['at'] !== 'number') return input;
  const { at, ...rest } = input;
  return { ...rest, atMs: Math.round(Number(at) * 1000) };
}

const Entry = z.preprocess(
  legacyAt,
  z.object({
    fingerprint: z.string(),
    atMs: z.number(),
    ok: z.boolean(),
    // the memory ceiling (MB) its last build was killed at: tried again nightly, or once the ceiling is higher (`true`
    // was written before the ceiling was kept, which was 2560 MB then)
    oom: z.union([z.number(), z.literal(true).transform(() => 2560)]).optional(),
    error: z.string().optional(), // why its last build failed: tried again once the repository changes
    version: z.string().optional(), // the program's version that failed: a new one tries every failed repository again
    // builds in a row the program aborted before publishing (the previous index kept serving): tried again after
    // DEBOUNCE_MS, and a failure from ABORTS_BEFORE_FAILURE on
    aborted: z.number().optional(),
  }),
);
type Entry = z.infer<typeof Entry>;
const Indexed = z.record(z.string(), Entry);
type Indexed = z.infer<typeof Indexed>;

export function indexed(ctx: Ctx): Indexed {
  const parsed = Indexed.safeParse(readJsonLoose(ctx.paths.codeIndex) ?? {});
  return parsed.success ? parsed.data : {};
}

function remember(ctx: Ctx, repo: string, entry: Omit<Entry, 'atMs'>): void {
  writeText(ctx.paths.codeIndex, JSON.stringify({ ...indexed(ctx), [repo]: { ...entry, atMs: ctx.now() } }));
}

// A pause a build hit (a program it runs could not start), held for the setup it was hit with.
const Pause = z.object({ why: z.string(), setup: z.string() });

// What a pause holds for: the program's version and the memory ceiling; a new binary or a higher ceiling lifts it.
async function setup(ctx: Ctx): Promise<string> {
  return `${(await version(ctx)) ?? ''}@${memoryCeilingMb()}`;
}

// Why no build runs at all (the program or one it runs with is missing or does not start), or ''.
export async function paused(ctx: Ctx): Promise<string> {
  const why = await problem(ctx);
  if (why) return why;
  const missing = ['nice', 'ionice'].find((p) => !Bun.which(p));
  if (missing) return `${missing} is not installed`;
  const held = Pause.safeParse(readJsonLoose(ctx.paths.codeIndexPause));
  if (!held.success) return '';
  if (held.data.setup === (await setup(ctx))) return held.data.why;
  removeTree(ctx.paths.codeIndexPause);
  return '';
}

async function pause(ctx: Ctx, why: string): Promise<void> {
  writeText(ctx.paths.codeIndexPause, JSON.stringify({ why, setup: await setup(ctx) }));
}

// The most a build may use: MEMORY_CEILING_MB, or MEMORY_SHARE of the agent's own limit when that is lower.
export function memoryCeilingMb(cgroup = '/sys/fs/cgroup'): number {
  try {
    const limit = fileText(join(cgroup, 'memory.max')).trim();
    if (/^\d+$/.test(limit)) return Math.min(MEMORY_CEILING_MB, Math.floor((Number(limit) / 2 ** 20) * MEMORY_SHARE));
  } catch {
    // no limit to read
  }
  return MEMORY_CEILING_MB;
}

// The processes of one build: those with `MARK=<run>` in their environment. Its index runs in a daemon and a worker
// that leave the build's process group and session, so the group alone would miss them.
export function runPids(run: string, proc = '/proc'): number[] {
  const mark = `${MARK}=${run}`;
  return folderNames(proc)
    .filter((d) => /^\d+$/.test(d))
    .flatMap((pid) => {
      try {
        return fileText(join(proc, pid, 'environ'))
          .split('\0')
          .includes(mark)
          ? [Number(pid)]
          : [];
      } catch {
        return []; // ended meanwhile, or not ours to read
      }
    });
}

// The memory those processes hold, in MB: their proportional share (so shared pages count once) of anonymous and shared
// memory, which can't be dropped the way mapped files can; the measured peaks above are the same kind.
export function runMemoryMb(pids: readonly number[], proc = '/proc'): number {
  let kb = 0;
  for (const pid of pids) {
    try {
      const rollup = fileText(join(proc, String(pid), 'smaps_rollup'));
      for (const kind of ['Anon', 'Shmem'])
        kb += Number(new RegExp(`^Pss_${kind}:\\s+(\\d+)`, 'm').exec(rollup)?.[1] ?? 0);
    } catch {
      // ended meanwhile
    }
  }
  return kb / 1024;
}

export function hasIndex(ctx: Ctx, repo: string): boolean {
  return pathExists(join(cacheDir(ctx), `${projectName(repo)}.db`));
}

export interface Project {
  repo: string;
  turnEnded: number; // epoch ms the newest chat turn in it ended; 0 for none
}

// The agent's T3 projects, by their folder, with when a chat turn last ended in each.
export function projects(ctx: Ctx): Project[] {
  if (!pathExists(ctx.paths.t3Db)) return [];
  const rows = readNow({ userdata: ctx.t3.userdata(), db: ctx.paths.t3Db }, 'its projects', projectsEnded);
  return rows.flatMap((r) =>
    r.root && isAbsolute(r.root) ? [{ repo: resolve(r.root), turnEnded: r.ended ? epochMs(r.ended) : 0 }] : [],
  );
}

async function git(ctx: Ctx, repo: string, ...args: string[]): Promise<string | null> {
  const r = await ctx.sh.exec(['git', '--no-optional-locks', '-C', repo, ...args], { timeoutMs: 60_000 });
  return r.code === 0 ? r.stdout : null;
}

// The repository's main checkout state (its HEAD and what is changed in it), or null when `repo` is no repository's
// top folder or is a worktree (a chat in a worktree asks its main checkout's index).
export async function fingerprint(ctx: Ctx, repo: string): Promise<string | null> {
  const where = await git(ctx, repo, 'rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir');
  const [top, gitDir, common] = (where ?? '').trim().split('\n');
  if (!top || resolve(top) !== repo || resolve(repo, gitDir ?? '') !== resolve(repo, common ?? '')) return null;
  const head = (await git(ctx, repo, 'rev-parse', '--verify', '--quiet', 'HEAD')) ?? '';
  const changed = await git(ctx, repo, 'status', '--porcelain=v1', '-z');
  if (changed === null) return null;
  return sha256Hex(`${head}\0${changed}`, 16);
}

// `git status` paths (untracked ones in full, ignored ones left out).
async function statusPaths(ctx: Ctx, repo: string): Promise<Set<string>> {
  const out = (await git(ctx, repo, 'status', '--porcelain=v1', '-z', '--untracked-files=all')) ?? '';
  return new Set(out.split('\0').flatMap((e) => (e.length > 3 ? [e.slice(3)] : [])));
}

function itsFile(path: string): boolean {
  return ITS_FILES.some((f) => (f.endsWith('/') ? path.startsWith(f) : path === f || path.startsWith(`${f}/`)));
}

// What the run left in `git status` that the code index writes: never allowed.
export function leaked(before: ReadonlySet<string>, after: ReadonlySet<string>): string[] {
  return [...after].filter((p) => !before.has(p) && itsFile(p)).toSorted();
}

export interface Ran {
  code: number;
  out: string; // the tail of what it printed on stderr
  stdout?: string; // its JSON result
  oom?: boolean; // killed at its memory ceiling
}

// Whether the program said it aborted before publishing and left the previous index intact (files changed during the
// run, or a transient discovery failure): not a failure of the repository.
function abortedKeepingIndex(stdout: string | undefined): boolean {
  try {
    const result: unknown = JSON.parse(stdout ?? '');
    return isRecord(result) && result['status'] === ABORTED;
  } catch {
    return false;
  }
}

// Runs the indexer with `argv`; ends it when `cancelled` aborts.
export type Runner = (argv: string[], cancelled: AbortSignal) => Promise<Ran>;

export interface Limits {
  limitMs: number; // stopped after this long
  memoryMb: number; // killed once its processes use more
  watchMs?: number; // how often its memory is read
}

// The indexer at the lowest priority: nice 19 and idle I/O, in an agent through agent-throttle-run (the host broker's
// memory admission); the host agent runs beside the broker, not under it, so nice alone
export function lowest(program: string, throttle: string | null = Bun.which('agent-throttle-run')): string[] {
  const nice = throttle ? [throttle, PROGRAM] : ['nice', '-n', '19'];
  return [...nice, 'ionice', '-c3', program];
}

// One repository's build or update: the same call, which only redoes what changed.
export function indexArgs(repo: string): string[] {
  return ['cli', '--quiet', 'index_repository', '--repo-path', repo];
}

export interface IndexData {
  repo: string;
  why: 'first' | 'changed' | 'nightly';
}

// One repository's index built or updated; what it did, for the job's result. It never throws: a repository's failure
// is kept with it (its row on the Sign-ins page), a missing program pauses the index, so no job fails or retries.
export async function runIndex(ctx: Ctx, data: IndexData, cancelled: AbortSignal, runner: Runner): Promise<string> {
  if (!on(ctx)) return 'the code index is off';
  const why = await paused(ctx);
  if (why) return `paused: ${why}`;
  const { repo } = data;
  try {
    return await build(ctx, repo, cancelled, runner);
  } catch (error) {
    const text = errorText(error);
    remember(ctx, repo, { fingerprint: '', ok: false, error: text, version: (await version(ctx)) ?? '' });
    return `failed: ${text}`;
  }
}

async function build(ctx: Ctx, repo: string, cancelled: AbortSignal, runner: Runner): Promise<string> {
  const now = await fingerprint(ctx, repo);
  if (now === null) return `${repo} is no repository's main checkout`;
  const last = indexed(ctx)[repo];
  const fresh = hasIndex(ctx, repo);
  if (fresh && last?.ok && last.fingerprint === now) return 'already up to date';
  // its settings live with its indexes: set again in case those were removed
  const unset = await configure(ctx);
  if (unset) throw new Error(unset);
  const before = await statusPaths(ctx, repo);
  const ran = await runner(indexArgs(repo), cancelled);
  if (ran.code === EXIT_MISSING) {
    // the program by name ("agent-throttle-run could not start"), from Bun's "... '/path/to/it'" or "... "it""
    const program = /['"]([^'"]+)['"]/.exec(ran.out)?.[1];
    await pause(
      ctx,
      program ? `${basename(program)} could not start` : 'a program the index runs with could not start',
    );
    return `paused: ${ran.out}`;
  }
  const left = leaked(before, await statusPaths(ctx, repo));
  const ver = (await version(ctx)) ?? '';
  // a failed run is remembered at the state it left, so only a later change (or a new version) tries it again
  const failed = async (error: string): Promise<string> => {
    remember(ctx, repo, { fingerprint: (await fingerprint(ctx, repo)) ?? now, ok: false, error, version: ver });
    return `failed: ${error}`;
  };
  if (left.length) return failed(`the code index wrote into the repository: ${left.join(', ')}`);
  if (ran.oom) {
    remember(ctx, repo, { fingerprint: now, ok: false, oom: memoryCeilingMb(), version: ver });
    return `${PROGRAM} ${ran.out}; the nightly run tries again`;
  }
  if (ran.code !== 0 && abortedKeepingIndex(ran.stdout)) {
    // the previous index still serves and nothing is wrong with the repository: its entry stays (with a new time, so the
    // debounce paces the next try), and only repeated aborts count as a failure. An entry that already failed for real
    // is not counted or hidden.
    const count = (last?.aborted ?? 0) + 1;
    const transient = !last || last.ok;
    if (transient && count >= ABORTS_BEFORE_FAILURE)
      return failed(`${PROGRAM} aborted ${count} builds in a row, the previous index is kept: ${ran.out}`);
    remember(ctx, repo, {
      fingerprint: '',
      ok: false,
      version: ver,
      ...last,
      ...(transient ? { aborted: count } : {}),
    });
    return `aborted, the previous index is kept; tries again in ${DEBOUNCE_MS / MINUTE_MS} minutes`;
  }
  if (ran.code !== 0) return failed(`${PROGRAM} ended with ${ran.code}: ${ran.out}`);
  remember(ctx, repo, { fingerprint: now, ok: true });
  return fresh ? 'updated' : 'indexed';
}

// The repositories to index now: new ones, and those changed since their index whose project had a chat turn end
// since, once DEBOUNCE_MS has passed (`nightly`: every changed one, and those that ran out of memory). A failed one is
// tried again at once under a new version, and one that ran out of memory under a higher ceiling.
export async function due(ctx: Ctx, nightly = false): Promise<IndexData[]> {
  if (!on(ctx) || (await paused(ctx))) return [];
  const seen = indexed(ctx);
  const ver = (await version(ctx)) ?? '';
  const ceiling = memoryCeilingMb();
  const out: IndexData[] = [];
  for (const p of projects(ctx)) {
    const last = seen[p.repo];
    const again = last !== undefined && !last.ok && (last.version !== ver || (last.oom ?? ceiling) < ceiling);
    const has = hasIndex(ctx, p.repo);
    // built once but its index is gone (removed, or built by the program before): at once
    const lost = last?.ok === true && !has;
    if (last && !nightly && !again && !lost) {
      if (last.oom !== undefined) continue;
      // an aborted build is tried again after the debounce even with no new chat turn
      const aborted = last.aborted !== undefined;
      if ((!aborted && p.turnEnded <= last.atMs) || ctx.now() - last.atMs < DEBOUNCE_MS) continue;
    }
    const now = await fingerprint(ctx, p.repo);
    if (now === null) continue;
    // a run that failed is tried again once the repository changes
    if (!last) out.push({ repo: p.repo, why: 'first' });
    else if (again || lost || last.oom !== undefined || last.fingerprint !== now)
      out.push({ repo: p.repo, why: nightly ? 'nightly' : has ? 'changed' : 'first' });
  }
  return out;
}

export function dedupeId(repo: string): string {
  return `index-${sha256Hex(repo, 16)}`;
}

export async function enqueue(queue: Queue, list: readonly IndexData[]): Promise<void> {
  for (const d of list) await add(queue, codeIndex, d, { deduplication: { id: dedupeId(d.repo) } });
}

// At start, before its worker: the code-index queue emptied (failed jobs, ones waiting on a retry, a build the restart
// stopped, and the keys that kept a repository from being queued again), so a start or a new setup (the program
// installed, a higher memory ceiling) queues each due build at once. Only its own queue: no other job is touched.
export async function clearIndexQueue(queue: Queue): Promise<void> {
  await obliterateAll(queue);
}

export async function scheduleNightly(queue: Queue): Promise<void> {
  await queue.upsertJobScheduler(
    codeIndexNightly.name,
    { pattern: NIGHTLY },
    { name: codeIndexNightly.name, data: {}, opts: codeIndexNightly.options },
  );
}

export interface Status {
  on: boolean;
  detail: string; // the switch's line: what the index is doing
  paused?: string; // why no build runs at all, and how it gets fixed
  notIndexed: { name: string; why: string }[]; // the repositories whose build failed or ran out of memory, a line each
  updated?: number; // epoch ms of the newest index, which the page shows as "updated 4 min ago"
}

// A repository whose build failed or ran out of memory; one with only aborted builds so far is still being tried.
function notIndexedYet(entry: Entry): boolean {
  return !entry.ok && entry.aborted === undefined;
}

// A failed repository's line: why, shortened to its first line.
function whyNot(entry: Entry): string {
  if (entry.oom !== undefined) return OUT_OF_MEMORY;
  const first = (entry.error ?? 'The build failed').split('\n')[0] ?? '';
  return `${short(first, 160)}; tries again once it changes`;
}

// What it knows about the agent's current projects (a removed project's entry is left out).
function current(ctx: Ctx): [string, Entry][] {
  const seen = indexed(ctx);
  return projects(ctx).flatMap((p) => {
    const entry = seen[p.repo];
    return entry ? [[p.repo, entry] as [string, Entry]] : [];
  });
}

const FIX =
  'agentctl update on the host reinstalls it, or agentctl doctor says what is wrong; indexing then starts again on its own.';

// The switch and its line (the running job's repository, else how many are indexed), and the repositories that failed
// or ran out of memory.
export async function status(ctx: Ctx, queue: Queue | undefined): Promise<Status> {
  if (!on(ctx))
    return { on: false, detail: 'Chats find their way around repositories by reading files.', notIndexed: [] };
  const why = await paused(ctx);
  if (why) return { on: true, detail: 'Indexing is paused', paused: `${capitalize(why)}. ${FIX}`, notIndexed: [] };
  const all = current(ctx).toSorted(([a], [b]) => nameOf(a).localeCompare(nameOf(b)));
  const notIndexed = all.flatMap(([repo, s]) => (notIndexedYet(s) ? [{ name: nameOf(repo), why: whyNot(s) }] : []));
  const [job] = queue ? await queue.getActive(0, 0) : [];
  const parsed = codeIndex.schema.safeParse(job?.data);
  if (job && parsed.success) return { on: true, detail: `Indexing ${nameOf(parsed.data.repo)}`, notIndexed };
  const done = all.filter(([repo, s]) => s.ok && hasIndex(ctx, repo));
  const [first] = done;
  if (first) {
    const what = done.length === 1 ? nameOf(first[0]) : `${done.length} projects`;
    const updated = Math.max(...done.map(([, s]) => s.atMs));
    return { on: true, detail: `${what} indexed`, notIndexed, updated };
  }
  const waiting = notIndexed.length
    ? 'Nothing indexed yet.'
    : 'Your T3 projects’ repositories get indexed in the background.';
  return { on: true, detail: waiting, notIndexed };
}

// The code index in counts, for the agent's summary: no project names, since anyone who sees the agent sees it.
// `attention` is the one thing the owner can act on (the hub's one Needs you item for it), or null.
export async function health(ctx: Ctx, queue: Queue | undefined): Promise<CodeIndexHealth> {
  const repos = projects(ctx);
  const all = current(ctx);
  const jobs = queue ? await queue.getJobs(['active', 'waiting', 'delayed', 'prioritized']) : [];
  const states = await Promise.all(jobs.filter((j) => j.name === codeIndex.name).map((j) => j.getState()));
  const why = on(ctx) ? await paused(ctx) : '';
  const failed = all.filter(([, s]) => notIndexedYet(s)).length;
  // short enough for a phone after the agent's name; paths and details are on the Sign-ins rows
  const attention = !on(ctx)
    ? null
    : why
      ? { title: 'code index paused', detail: pausedLine(why) }
      : failed
        ? { title: `${plural(failed, 'project')} not indexed`, detail: 'Open Sign-ins to see which and why' }
        : null;
  return {
    on: on(ctx),
    version: await version(ctx),
    projects: repos.length,
    indexed: all.filter(([repo, s]) => s.ok && hasIndex(ctx, repo)).length,
    building: states.filter((s) => s === 'active').length,
    queued: states.filter((s) => s !== 'active').length,
    notIndexed: failed,
    paused: why || null,
    attention,
  };
}

// A pause in a few plain words, without paths, and what fixes it: "the code index is missing; agentctl update
// reinstalls it".
export function pausedLine(why: string): string {
  if (why.startsWith('the code index (') && why.includes(' is not installed'))
    return 'the code index is missing; agentctl update reinstalls it';
  if (why.startsWith('the code index (') && why.endsWith(' does not start'))
    return 'the code index does not start; agentctl update reinstalls it';
  return `${why.replace(/ at \/\S+/g, '').slice(0, 80)}; agentctl doctor says how to fix it`;
}

function nameOf(repo: string): string {
  return repo.split('/').at(-1) ?? repo;
}
