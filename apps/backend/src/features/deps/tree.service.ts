// The files of a dependency run under <data>/state/deps: the base (the deployed release's tree with the accepted overlay),
// the scratch copy a set is tried on, the dependency files that passed, the accepted overlay, held.json and the run saved
// in run.json with the lock that keeps one process moving it. The run itself (programs, checks, moves) is
// upgrade.service.ts.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { writeJsonAtomicEffect } from '@agentlab/platform/files';
import * as fs from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { liveHolds, manifests, pinned, readManifest, type DepsHold as Held } from '@agentlab/platform/releases/held';
import { errorText } from '@agentlab/platform/utils/text';
import { Context, Effect, Layer } from 'effect';
import { DepsRunFailed } from './errors.ts';
import { restore, save, type RunSnapshot, type SavedRun } from '@/features/deps/machine.ts';
import {
  BASE,
  baseTree,
  CACHE,
  LOCK,
  RUN,
  SPLIT_OVER_FILES,
  type Candidate,
  type DepsEnv,
  versionsFrom,
  type Versions,
} from './utils/upgrade.ts';

// versions.json: {images: {name: image reference}, builds: {name: version}}.
const readVersions = (root: string): Versions =>
  versionsFrom(existsSync(join(root, 'versions.json')) ? readFileSync(join(root, 'versions.json'), 'utf8') : undefined);

const readBunVersion = (root: string): string => readFileSync(join(root, '.bun-version'), 'utf8').trim();

const copyTree = (from: string, to: string, filter?: (src: string) => boolean): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      cpSync(from, to, { recursive: true, ...(filter ? { filter } : {}) });
    },
    catch: fs.failed('copy', to),
  });

// A tree's dependency files, relative to its root: what the overlay holds.
const depFiles = (root: string): string[] => [
  ...manifests(root),
  'bun.lock',
  '.bun-version',
  ...(existsSync(join(root, 'versions.json')) ? ['versions.json'] : []),
];

// The bun tests under a folder: bunfig.toml leaves out the e2e folders (they run against built images)
const testFiles = (root: string, dir: string): string[] =>
  existsSync(join(root, dir))
    ? readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' }).filter(
        (f) => f.endsWith('.test.ts') && !f.split('/').some((part) => part === 'node_modules' || part === 'e2e'),
      )
    : [];

const hasTests = (root: string, dir: string): boolean => testFiles(root, dir).length > 0;

// Whether another live process holds the lock whose pid is `pid`.
const alive = (pid: number): Effect.Effect<boolean> =>
  Effect.sync(() => {
    try {
      if (pid > 0) process.kill(pid, 0);
      return pid > 0 && pid !== process.pid;
    } catch {
      return false; // its process is gone
    }
  });

export interface DepsTree {
  readonly versionsOf: (root: string) => Effect.Effect<Versions>;
  readonly bunVersionOf: (root: string) => Effect.Effect<string, DepsRunFailed>;
  // The commit a release was built from: its folder is named for it (agentctl's <commit>-<overlay>[-partial]).
  readonly releaseCommit: (release: string) => Effect.Effect<string, DepsRunFailed>;
  // The base copied into the scratch folder (no node_modules) with `set` applied.
  readonly prepare: (env: DepsEnv, set: readonly Candidate[]) => Effect.Effect<string, FsError>;
  readonly copyDepFiles: (from: string, to: string) => Effect.Effect<void, FsError>;
  readonly commitFiles: (env: DepsEnv) => Effect.Effect<string>;
  // The dependency files that passed become the accepted overlay (the one before it kept for a rollback). It lists all
  // they differ from the commit's own by, so upgrades accepted before (carried in the base) stay in it.
  readonly accept: (env: DepsEnv, passing: string) => Effect.Effect<void, FsError>;
  // The holds that still count against the base: older checks' holds and versions the base already has are dropped.
  readonly readHeld: (env: DepsEnv) => Effect.Effect<Record<string, Held>>;
  readonly writeHeld: (env: DepsEnv, holds: Record<string, Held>) => Effect.Effect<void, FsError>;
  readonly writeStatus: (env: DepsEnv, status: Record<string, unknown>) => Effect.Effect<void, FsError>;
  // The empty folder a sandbox takes as its /, made when it is missing.
  readonly sandboxRoot: (env: DepsEnv) => Effect.Effect<string, FsError>;
  // The folder of the run's package cache, made when it is missing.
  readonly cacheDir: (env: DepsEnv) => Effect.Effect<string, FsError>;
  // The test runs of the folders: each as it is, or, for a big one, its feature folders (and any test file beside them).
  readonly testUnits: (root: string, folders: readonly string[]) => Effect.Effect<string[]>;
  // Every folder under tests/ with bun tests (the web app's are Vitest's, tests/support the harness).
  readonly testFolders: (root: string) => Effect.Effect<string[]>;
  readonly hasTests: (root: string, dir: string) => Effect.Effect<boolean>;
  // The release's own tree as its commit has it: its files without the installed packages, the commit's dependency
  // files put back from BASE (the release was built with the overlay applied).
  readonly checkoutRelease: (release: string, tree: string) => Effect.Effect<void, FsError>;
  readonly exists: (path: string) => Effect.Effect<boolean>;
  // The run saved in run.json, undefined when there is none or it can't be read.
  readonly readRun: (env: DepsEnv) => Effect.Effect<SavedRun | undefined>;
  readonly restoreRun: (saved: SavedRun) => Effect.Effect<RunSnapshot, DepsRunFailed>;
  readonly saveRun: (env: DepsEnv, snapshot: RunSnapshot) => Effect.Effect<void, FsError>;
  // Folders and files of the run's folder gone (a name that is not there is fine).
  readonly clear: (env: DepsEnv, names: readonly string[]) => Effect.Effect<void, FsError>;
  readonly clearRun: (env: DepsEnv) => Effect.Effect<void, FsError>;
  // One process moves the run at a time: run.lock holds its pid (a lock whose process is gone is taken over). The
  // release of the lock, or undefined when another process holds it.
  readonly lock: (env: DepsEnv) => Effect.Effect<Effect.Effect<void, FsError> | undefined, FsError>;
}

export class DepsTreeService extends Context.Service<DepsTreeService, DepsTree>()('agentlab/deps/DepsTreeService', {
  make: Effect.sync((): DepsTree => {
    const prepare: DepsTree['prepare'] = (env, set) =>
      Effect.gen(function* preparing() {
        const scratch = join(env.dir, 'scratch');
        yield* fs.rm(scratch, { recursive: true, force: true });
        yield* copyTree(baseTree(env), scratch, (src) => !src.split('/').includes('node_modules'));
        const npm = new Map(set.filter((c) => c.kind === 'npm').map((c) => [c.name, c.to]));
        for (const rel of manifests(scratch)) {
          const path = join(scratch, rel);
          const m = readManifest(path);
          let changed = false;
          for (const field of ['dependencies', 'devDependencies'] as const) {
            const deps = m[field];
            if (!deps) continue;
            for (const name of Object.keys(deps)) {
              const to = npm.get(name);
              if (to !== undefined && deps[name] !== to) {
                deps[name] = to;
                changed = true;
              }
            }
          }
          if (changed) yield* fs.writeFile(path, `${JSON.stringify(m, null, 2)}\n`);
        }
        const pins = readVersions(scratch);
        let pinsChanged = false;
        for (const c of set) {
          if (c.kind === 'bun') yield* fs.writeFile(join(scratch, '.bun-version'), `${c.to}\n`);
          if (c.kind === 'image' || c.kind === 'build') {
            (c.kind === 'image' ? pins.images : pins.builds)[c.name] = c.to;
            pinsChanged = true;
          }
        }
        if (pinsChanged) yield* fs.writeFile(join(scratch, 'versions.json'), `${JSON.stringify(pins, null, 2)}\n`);
        return scratch;
      });

    const copyDepFiles: DepsTree['copyDepFiles'] = (from, to) =>
      Effect.gen(function* copying() {
        yield* fs.rm(to, { recursive: true, force: true });
        for (const rel of depFiles(from)) {
          yield* fs.mkdir(dirname(join(to, rel)), { recursive: true });
          yield* fs.copyFile(join(from, rel), join(to, rel));
        }
      });

    const commitFiles: DepsTree['commitFiles'] = (env) =>
      Effect.sync(() => {
        const kept = join(baseTree(env), BASE);
        return existsSync(kept) ? kept : baseTree(env);
      });

    return {
      versionsOf: (root) => Effect.sync(() => readVersions(root)),
      bunVersionOf: (root) =>
        Effect.try({ try: () => readBunVersion(root), catch: (cause) => new DepsRunFailed({ why: errorText(cause) }) }),
      releaseCommit: (release) =>
        Effect.try({
          try: () => {
            const name = basename(realpathSync(release));
            return /^[0-9a-f]{40}(?=-|$)/.exec(name)?.[0] ?? name;
          },
          catch: (cause) => new DepsRunFailed({ why: errorText(cause) }),
        }),
      prepare,
      copyDepFiles,
      commitFiles,
      accept: (env, passing) =>
        Effect.gen(function* accepting() {
          const next = join(env.dir, 'overlay.new');
          yield* copyDepFiles(passing, next);
          const base = yield* commitFiles(env);
          const baseLock = createHash('sha256')
            .update(readFileSync(join(base, 'bun.lock')))
            .digest('hex');
          const was = readVersions(base);
          const installed = readVersions(baseTree(env)); // this install's pins the run started from (agentctl's overlay.ts)
          const now = readVersions(passing);
          // what differs from the commit, and what the run moved: an upgrade that lands on the commit's version must still
          // reach the install, whose own pins (state/deps/pins.json) win over the commit's
          const moved = (kind: 'images' | 'builds'): Record<string, string> =>
            Object.fromEntries(
              Object.entries(now[kind]).filter(([name, v]) => was[kind][name] !== v || installed[kind][name] !== v),
            );
          const pinnedBefore = pinned(base);
          const bun = readBunVersion(passing);
          const bunMoved = bun !== readBunVersion(base) || bun !== readBunVersion(baseTree(env));
          // what agentctl needs to build a release from it: the versions, and the commit's lock they were tried against
          yield* writeJsonAtomicEffect(join(next, 'overlay.json'), {
            at: Date.now(),
            baseLock,
            npm: Object.fromEntries([...pinned(passing)].filter(([name, v]) => pinnedBefore.get(name) !== v)),
            bun: bunMoved ? bun : null,
            images: moved('images'),
            builds: moved('builds'),
          });
          const current = join(env.dir, 'overlay');
          const previous = join(env.dir, 'overlay.prev');
          if (existsSync(current)) {
            yield* fs.rm(previous, { recursive: true, force: true });
            yield* fs.rename(current, previous);
          }
          yield* fs.rename(next, current);
        }),
      readHeld: (env) =>
        Effect.sync(() => {
          let raw: unknown;
          try {
            raw = JSON.parse(readFileSync(join(env.dir, 'held.json'), 'utf8'));
          } catch {
            return {};
          }
          return liveHolds(raw, baseTree(env));
        }),
      writeHeld: (env, holds) => writeJsonAtomicEffect(join(env.dir, 'held.json'), holds),
      writeStatus: (env, status) => writeJsonAtomicEffect(join(env.dir, 'status.json'), status),
      sandboxRoot: (env) =>
        Effect.gen(function* rooting() {
          const root = join(env.dir, 'sandbox-root');
          yield* fs.mkdir(root, { recursive: true });
          return root;
        }),
      cacheDir: (env) =>
        Effect.gen(function* caching() {
          const cache = join(env.dir, CACHE);
          yield* fs.mkdir(cache, { recursive: true });
          return cache;
        }),
      testUnits: (root, folders) =>
        Effect.sync(() =>
          folders.flatMap((folder) => {
            if (testFiles(root, folder).length <= SPLIT_OVER_FILES) return [folder];
            return readdirSync(join(root, folder), { withFileTypes: true })
              .filter((e) =>
                e.isDirectory() ? !['support', 'node_modules'].includes(e.name) : e.name.endsWith('.test.ts'),
              )
              .map((e) => `${folder}/${e.name}`)
              .filter((unit) => unit.endsWith('.test.ts') || hasTests(root, unit))
              .sort();
          }),
        ),
      testFolders: (root) =>
        Effect.sync(() => {
          const top = join(root, 'tests');
          if (!existsSync(top)) return [];
          return readdirSync(top)
            .filter((d) => !['web', 'ui', 'support'].includes(d))
            .map((d) => `tests/${d}`)
            .filter((d) => hasTests(root, d))
            .sort();
        }),
      hasTests: (root, dir) => Effect.sync(() => hasTests(root, dir)),
      checkoutRelease: (release, tree) =>
        Effect.gen(function* checkingOut() {
          const from = yield* Effect.try({ try: () => realpathSync(release), catch: fs.failed('resolve', release) });
          yield* fs.rm(tree, { recursive: true, force: true });
          yield* copyTree(from, tree, (src) => {
            const rel = relative(from, src);
            return rel !== BASE && rel !== '.built' && !rel.split('/').includes('node_modules');
          });
          if (existsSync(join(from, BASE))) yield* copyTree(join(from, BASE), tree);
        }),
      exists: (path) => Effect.sync(() => existsSync(path)),
      readRun: (env) =>
        Effect.sync(() => {
          try {
            return JSON.parse(readFileSync(join(env.dir, RUN), 'utf8')) as SavedRun;
          } catch {
            return undefined;
          }
        }),
      restoreRun: (saved) =>
        Effect.try({
          try: () => restore(saved),
          catch: (cause) => new DepsRunFailed({ why: errorText(cause) }),
        }),
      saveRun: (env, snapshot) => writeJsonAtomicEffect(join(env.dir, RUN), save(snapshot)),
      clear: (env, names) =>
        Effect.forEach(names, (name) => fs.rm(join(env.dir, name), { recursive: true, force: true }), {
          discard: true,
        }),
      clearRun: (env) => fs.rm(join(env.dir, RUN), { force: true }),
      lock: (env) =>
        Effect.gen(function* locking() {
          const path = join(env.dir, LOCK);
          for (let tries = 0; tries < 2; tries += 1) {
            const taken = yield* Effect.sync(() => {
              try {
                writeFileSync(path, String(process.pid), { flag: 'wx' });
                return true;
              } catch {
                return false;
              }
            });
            if (taken) return fs.rm(path, { force: true });
            if (yield* alive(Number(readFileSync(path, 'utf8').trim()))) return undefined;
            yield* fs.rm(path, { force: true });
          }
          return undefined;
        }),
    };
  }),
}) {
  static readonly layer: Layer.Layer<DepsTreeService> = Layer.effect(this, this.make);
}
