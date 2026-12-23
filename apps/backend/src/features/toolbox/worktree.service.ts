// `git worktree add`, cloned: on a disk with reflinks (btrfs; agentctl formats agent disks so), the new worktree is a
// copy-on-write clone of the repository's main checkout (its node_modules and build output too), so it costs only the
// files it changes. git then reads that checkout's commit into the index, drops the files the main checkout has that
// git neither tracks nor ignores, and checks out the target, writing only what differs. Where cloning can't work it
// is a plain worktree: this only ever saves space, it never fails a command that would have worked. The git shim
// (agent-git) sends `git worktree add` here; `git worktree remove` needs nothing special.
// Even a clone makes every file anew, a minute for the half million of a large node_modules. So the repository keeps a
// copy of the main checkout's packages in a btrfs subvolume, and a worktree gets a snapshot of it at once. The copy is
// made after the first worktree that had to clone them, and again once an install changed them (`keep`).
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdir, rename, rm } from '@agentlab/platform/files/fs';
import { writeErr } from '@agentlab/platform/io/stdio';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { ToolboxFailed } from './errors.ts';
import { INSTALLED, KEPT, LOCKS, SKIP, worktreePaths, type Done, type Options } from './utils/worktree.ts';

const defaults = (): Options => ({
  git: process.env['AGENT_REAL_GIT'] || '/usr/local/bin/git',
  clone: ['cp', '-a', '--reflink=always'],
  subvolume: ['btrfs', '-q', 'subvolume', 'create'],
  snapshot: ['btrfs', '-q', 'subvolume', 'snapshot'],
  keepLater: (main) =>
    Effect.sync(() => {
      Bun.spawn([...process.argv.slice(0, 2), 'keep', main], {
        stdio: ['ignore', 'ignore', 'ignore'],
        detached: true,
      }).unref();
    }),
  cwd: process.cwd(),
  err: writeErr,
});

export class ToolboxWorktreeService extends Context.Service<
  ToolboxWorktreeService,
  // the exit code of `add <git worktree add's arguments>`, or of `keep <main checkout>`
  { readonly run: (argv: readonly string[]) => Effect.Effect<number> }
>()('agentlab/toolbox/ToolboxWorktreeService') {
  static make(options?: Options) {
    const opts = options ?? defaults();
    const spawned = (cmd: string[], cwd?: string, quiet = true): Effect.Effect<Done> =>
      Effect.sync(() => {
        const p = Bun.spawnSync(cmd, {
          ...(cwd ? { cwd } : {}),
          stdout: quiet ? 'pipe' : 'inherit',
          stderr: quiet ? 'pipe' : 'inherit',
          stdin: 'ignore',
        });
        return { code: p.exitCode, stdout: p.stdout?.toString() ?? '', stderr: p.stderr?.toString() ?? '' };
      });

    const git = (...args: string[]): Effect.Effect<string, ToolboxFailed> =>
      Effect.gen(function* running() {
        const p = yield* spawned([opts.git, ...args]);
        if (p.code) {
          return yield* new ToolboxFailed({
            step: 'git',
            why: `git ${args.slice(0, 3).join(' ')}: ${p.stderr.trim().slice(-300)}`,
          });
        }
        return p.stdout.trim();
      });

    const worktrees = (repo: string) => Effect.map(git('-C', repo, 'worktree', 'list', '--porcelain'), worktreePaths);

    // The repository's main working tree: where its dependencies are installed.
    const mainCheckout = (repo: string) =>
      Effect.map(git('-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'), (common) =>
        dirname(common),
      );

    const removeCopies = (path: string, copied: readonly string[]) =>
      Effect.forEach(copied, (name) => {
        const target = `${path}/${name}`;
        return Effect.try({
          try: () => lstatSync(target).isDirectory(),
          catch: () => 'already gone',
        }).pipe(
          Effect.flatMap((directory) => rm(target, { recursive: directory, force: true })),
          Effect.ignore, // already gone
        );
      });

    // What the installed packages of the checkout at `main` are: another value once an install changed them; undefined
    // when it has none.
    const packagesKey = (main: string): Effect.Effect<string | undefined> =>
      Effect.sync(() => {
        const packages = join(main, 'node_modules');
        if (!statSync(packages, { throwIfNoEntry: false })?.isDirectory()) return undefined;
        const hash = createHash('sha256');
        for (const path of LOCKS.map((name) => join(main, name))) {
          if (existsSync(path)) hash.update(path).update(readFileSync(path));
        }
        for (const name of INSTALLED) {
          const found = statSync(join(packages, name), { throwIfNoEntry: false });
          hash.update(`${name} ${found?.mtimeMs ?? 'none'};`);
        }
        return hash.digest('hex').slice(0, 24);
      });

    const keptAt = (main: string, key: string): Effect.Effect<string, ToolboxFailed> =>
      Effect.map(git('-C', main, 'rev-parse', '--path-format=absolute', '--git-common-dir'), (common) =>
        join(common, KEPT, key),
      );

    // The main checkout's packages into the new worktree as a snapshot of the kept copy; false when none is kept as
    // they are now.
    const snapshot = (main: string, path: string): Effect.Effect<boolean, ToolboxFailed> =>
      Effect.gen(function* snapping() {
        const key = yield* packagesKey(main);
        if (!key) return false;
        const kept = yield* keptAt(main, key);
        if (!existsSync(kept)) return false;
        return !(yield* spawned([...opts.snapshot, kept, `${path}/node_modules`])).code;
      });

    // The copy of the main checkout's packages that later worktrees are snapshots of, made when it is not there as they
    // are now; the older ones go. On a disk without subvolumes nothing is kept.
    const keep = (main: string) =>
      Effect.gen(function* keeping() {
        const key = yield* packagesKey(main);
        if (!key) return 0;
        const kept = yield* keptAt(main, key);
        const folder = dirname(kept);
        const making = `${folder}/making`; // one at a time: whoever made this folder
        yield* mkdir(folder, { recursive: true });
        const since = statSync(making, { throwIfNoEntry: false })?.mtimeMs;
        if (since !== undefined && Date.now() - since > HOUR_MS) yield* rm(making, { recursive: true, force: true });
        if (existsSync(kept) || existsSync(making)) return 0;
        yield* mkdir(making);
        yield* Effect.gen(function* copying() {
          const copy = `${making}/copy`;
          if ((yield* spawned([...opts.subvolume, copy])).code) return;
          if ((yield* spawned([...opts.clone, `${main}/node_modules/.`, copy])).code) return;
          if ((yield* packagesKey(main)) !== key) return; // an install ran meanwhile
          yield* rename(copy, kept);
          for (const name of readdirSync(folder)) {
            if (name !== key && name !== 'making') yield* rm(`${folder}/${name}`, { recursive: true, force: true });
          }
        }).pipe(Effect.ensuring(Effect.ignore(rm(making, { recursive: true, force: true }))));
        return 0;
      });

    // The main checkout's files into the new worktree (which holds only its .git link), as clones; on any failure the
    // worktree is left as git made it.
    const clone = (main: string, path: string): Effect.Effect<void, ToolboxFailed> => {
      const copied: string[] = [];
      let slow = false; // the packages had to be cloned
      return Effect.gen(function* cloning() {
        const names = yield* Effect.sync(() => readdirSync(main).toSorted());
        for (const name of names) {
          if (SKIP.has(name)) continue;
          if (name === 'node_modules') {
            if (yield* snapshot(main, path)) {
              copied.push(name);
              continue;
            }
            slow = true;
          }
          const p = yield* spawned([...opts.clone, `${main}/${name}`, `${path}/${name}`]);
          if (p.code) {
            return yield* new ToolboxFailed({
              step: 'clone',
              why: p.stderr.trim().slice(-200) || `${opts.clone.join(' ')} failed`,
            });
          }
          copied.push(name);
        }
        const head = yield* git('-C', main, 'rev-parse', 'HEAD');
        yield* git('-C', path, 'read-tree', head); // what the clone holds
        yield* git('-C', path, 'update-index', '-q', '--refresh');
        yield* git('-C', path, 'clean', '-fdq'); // files the main checkout had that git neither tracks nor ignores
        if (slow) yield* opts.keepLater(main);
      }).pipe(
        Effect.onError(() =>
          removeCopies(path, copied).pipe(Effect.andThen(Effect.ignore(git('-C', path, 'read-tree', '--empty')))),
        ),
      );
    };

    // `git worktree add args`: made with --no-checkout, cloned when it can be, then checked out (as git does unless
    // --no-checkout was asked for; a clone is always checked out, since its files are already there).
    const add = (args: readonly string[]) =>
      Effect.gen(function* adding() {
        const repo = opts.cwd;
        const before = yield* worktrees(repo);
        const plain = !args.includes('--no-checkout');
        const made = yield* spawned(
          [opts.git, 'worktree', 'add', '--no-checkout', ...args.filter((a) => a !== '--no-checkout')],
          repo,
          false,
        );
        if (made.code) return made.code;
        const fresh = [...(yield* worktrees(repo))].filter((w) => !before.has(w)).toSorted();
        const path = fresh[0];
        if (fresh.length !== 1 || path === undefined) return 0;
        const main = yield* mainCheckout(repo);
        const cloned =
          realpathSync(main) !== realpathSync(path) &&
          (yield* clone(main, path).pipe(
            Effect.as(true),
            Effect.catchTag('ToolboxFailed', (error) =>
              Effect.sync(() => {
                opts.err(`agent-git-worktree: a plain checkout instead of a clone (${error.why})\n`);
                return false;
              }),
            ),
          ));
        if (plain || cloned)
          return (yield* spawned([opts.git, '-C', path, 'reset', '-q', '--hard', 'HEAD'], undefined, false)).code;
        return 0;
      }).pipe(Effect.catchTag('ToolboxFailed', (error) => Effect.die(error))); // git itself could not be asked: a crash, as before

    const run = (argv: readonly string[]) =>
      Effect.suspend(() => {
        const main = argv[1];
        if (argv[0] === 'keep' && main) return keep(main).pipe(Effect.orDie);
        if (argv[0] !== 'add') {
          opts.err('usage: agent-git-worktree add <git worktree add arguments>\n');
          return Effect.succeed(2);
        }
        return add(argv.slice(1));
      });

    return Effect.succeed({ run });
  }

  static layer(options?: Options): Layer.Layer<ToolboxWorktreeService> {
    return Layer.effect(
      ToolboxWorktreeService,
      Effect.suspend(() => ToolboxWorktreeService.make(options)),
    );
  }
}
