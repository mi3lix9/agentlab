// `git worktree add`, cloned: on a disk with reflinks (btrfs; agentctl formats agent disks so), the new worktree is a
// copy-on-write clone of the repository's main checkout (its node_modules and build output too), so it costs only the
// files it changes. git then reads that checkout's commit into the index, drops the files the main checkout has that
// git neither tracks nor ignores, and checks out the target, writing only what differs. Where cloning can't work it
// is a plain worktree: this only ever saves space, it never fails a command that would have worked. The git shim
// (agent-git) sends `git worktree add` here; `git worktree remove` needs nothing special.
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { rm } from '@agentlab/platform/files/fs';
import { writeErr } from '@agentlab/platform/io/stdio';
import { Context, Effect, Layer } from 'effect';
import { ToolboxFailed } from './errors.ts';
import { SKIP, worktreePaths, type Done, type Options } from './utils/worktree.ts';

const defaults = (): Options => ({
  git: process.env['AGENT_REAL_GIT'] || '/usr/local/bin/git',
  clone: ['cp', '-a', '--reflink=always'],
  cwd: process.cwd(),
  err: writeErr,
});

export class ToolboxWorktreeService extends Context.Service<
  ToolboxWorktreeService,
  // `git worktree add`'s exit code, for the arguments the command was given (`add ...`)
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

    // The main checkout's files into the new worktree (which holds only its .git link), as clones; on any failure the
    // worktree is left as git made it.
    const clone = (main: string, path: string): Effect.Effect<void, ToolboxFailed> => {
      const copied: string[] = [];
      return Effect.gen(function* cloning() {
        const names = yield* Effect.sync(() => readdirSync(main).toSorted());
        for (const name of names) {
          if (SKIP.has(name)) continue;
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
