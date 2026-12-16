// git in a companion checkout as its owner, never root (reaching a checkout under the root-only data folder through a bind
// mount, reachable).
import { SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { Failed } from '@/core/errors.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import { CompanionsBuildService, type CompanionsBuild } from './build.service.ts';
import { CompanionsNoCheckout, CompanionsNotPlain } from './errors.ts';
import type { Checkout, Inside, Scratch } from './utils/checkout.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { AUTHOR, BRANCH, VIEWS } from './utils/template.ts';

export interface CompanionsCheckout {
  // the checkout at `path` for git, as its owner; fails when the checkout, or a folder between it and `base` (the
  // agent's folder, or the folder holding it), is a link or a file, or when there is no checkout yet
  open(
    path: string,
    inside?: Inside | null,
    base?: string,
  ): Effect.Effect<Checkout, Fails | CompanionsNotPlain | CompanionsNoCheckout>;
  // `path`, or, when root runs git as an owner who can't walk to it (people's folders sit under the root-only <data>),
  // a bind mount of it under the views folder for as long as `fn` takes. git still runs as the owner, never root.
  // The mount is of the checkout as opened from `base` part by part (its /proc fd), so a part swapped for a link
  // after that check can't make root mount another folder
  reachable<A, E, R>(
    path: string,
    uid: number,
    fn: (where: string) => Effect.Effect<A, E, R>,
    base?: string,
  ): Effect.Effect<A, E | Fails, R>;
}

export class CompanionsCheckoutService extends Context.Service<CompanionsCheckoutService, CompanionsCheckout>()(
  'agentlab/companions/CompanionsCheckoutService',
) {
  static make(util: UtilApi, build: CompanionsBuild, views: string = VIEWS): CompanionsCheckout {
    // the checkout once it is known plain, with the owner it has
    const checkoutOf = (path: string, uid: number, inside: Inside | null, base: string, rel: string): Checkout => {
      const forOwner = (): Effect.Effect<boolean> => Effect.map(util.isRoot, (root) => root && uid !== 0);

      const asOwner = (): Effect.Effect<string[]> =>
        Effect.map(forOwner(), (owner) =>
          owner && !inside ? ['setpriv', `--reuid=${uid}`, `--regid=${uid}`, '--clear-groups', '--'] : [],
        );

      // a host path as git sees it (the container's path for it when inside)
      const seen = (hostPath: string): Effect.Effect<string, Failed> => {
        if (!inside) return Effect.succeed(hostPath);
        const mapped = inside.map(hostPath);
        return mapped === null
          ? Effect.fail(new Failed(`${hostPath} is not mounted in the agent's container`))
          : Effect.succeed(mapped);
      };

      const git = (
        args: string[],
        check = true,
        env: Record<string, string> = {},
      ): Effect.Effect<[number, string], Fails> =>
        Effect.gen(function* gitting() {
          const own = { HOME: path, GIT_CONFIG_NOSYSTEM: '1', ...env };
          if (inside) {
            const vars: string[] = [];
            for (const [k, v] of Object.entries(own)) vars.push('-e', `${k}=${v.startsWith('/') ? yield* seen(v) : v}`);
            const cmd = ['docker', 'exec', '-u', `${uid}:${uid}`, ...vars, inside.container];
            return yield* util.run([...cmd, 'git', '-C', yield* seen(path), ...AUTHOR, ...args], { check });
          }
          return yield* util.run([...(yield* asOwner()), 'git', '-C', path, ...AUTHOR, ...args], {
            check,
            env: { ...process.env, ...own },
          });
        });

      const rev = (ref: string): Effect.Effect<string, Fails> =>
        Effect.map(git(['rev-parse', '--verify', '-q', ref], false), ([rc, out]) => (rc === 0 ? out.trim() : ''));

      const root = (): Effect.Effect<string, Fails> =>
        Effect.map(git(['rev-list', '--max-parents=0', 'HEAD']), ([, out]) => out.split(/\s+/).findLast(Boolean) ?? '');

      const scratch = (prefix: string): Effect.Effect<Scratch, Fails> =>
        Effect.gen(function* scratching() {
          const parent = yield* Effect.sync(() =>
            inside ? new SafeFolder(base, join(rel, '.git')) : new SafeFolder(tmpdir(), ''),
          );
          const name = `${prefix}${randomBytes(6).toString('hex')}`;
          const folder = yield* Effect.try({
            try: () => {
              mkdirSync(parent.path(name), 0o700);
              return parent.folder(name);
            },
            catch: (error) => error,
          }).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                parent.close();
              }),
            ),
            Effect.orDie,
          );
          const st = folder.stat();
          if (st.uid !== (process.getuid?.() ?? 0) || (st.mode & 0o7777) !== 0o700) {
            yield* Effect.sync(() => {
              folder.close();
              parent.close();
            });
            return yield* new Failed(
              `${join(path, '.git', name)} changed before agentctl could use it; run the update again`,
            );
          }
          return {
            path: join(inside ? join(path, '.git') : tmpdir(), name),
            here: folder.proc,
            own: Effect.flatMap(forOwner(), (owner) =>
              Effect.sync(() => {
                if (owner) folder.chownTree(uid);
              }),
            ),
            drop: Effect.sync(() => {
              try {
                for (const e of folder.entries()) folder.removeTree(e.name);
                folder.close();
                if (parent.lstat(name)?.isDirectory()) parent.removeTree(name); // emptied: only its own name, never a link
              } finally {
                folder.close();
                parent.close();
              }
            }),
          };
        });

      const snapshotTree = (objects?: string): Effect.Effect<string, Fails> =>
        Effect.acquireUseRelease(
          scratch('agentlab-template-'),
          (tmp) =>
            Effect.gen(function* snapshotting() {
              yield* build.writeTemplate(join(tmp.here, 'tree'));
              const work = join(tmp.path, 'tree');
              const env: Record<string, string> = { GIT_INDEX_FILE: join(tmp.path, 'index'), GIT_WORK_TREE: work };
              if (objects) {
                env['GIT_OBJECT_DIRECTORY'] = objects;
                env['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = join(path, '.git', 'objects');
              }
              yield* tmp.own; // the owner must be able to read the copy and write the index
              yield* git(['add', '-A'], true, env);
              return (yield* git(['write-tree'], true, env))[1].trim();
            }),
          (tmp) => tmp.drop,
        );

      return {
        path,
        uid,
        inside,
        forOwner,
        asOwner,
        git,
        scratch,
        unreadable: () =>
          Effect.map(git(['rev-parse', '--git-dir'], false), ([rc, out]) => {
            const m = /unknown repository extensions? found:[^\n]*(?:\n[ \t]+\S[^\n]*)*/i.exec(out); // names one per line
            const what = m?.[0].replace(/\s+/g, ' ').trim();
            return rc && what
              ? `this host's git is too old for the checkout (${what}); it is updated while its agent runs`
              : '';
          }),
        rev,
        has: (revision, file) => Effect.map(git(['cat-file', '-e', `${revision}:${file}`], false), ([rc]) => rc === 0),
        root,
        ensureBranch: () =>
          Effect.gen(function* branching() {
            if (yield* rev(`refs/heads/${BRANCH}`)) return false;
            yield* git(['branch', BRANCH, yield* root()]);
            return true;
          }),
        snapshotTree,
        commitSnapshot: (tree, label) =>
          Effect.gen(function* committing() {
            const tip = yield* rev(`refs/heads/${BRANCH}`);
            const made = (yield* git(['commit-tree', tree, '-p', tip, '-m', `agentlab template ${label}`]))[1].trim();
            yield* git(['update-ref', `refs/heads/${BRANCH}`, made, tip]);
            return [tip, made] as [string, string];
          }),
        clean: () => Effect.map(git(['status', '--porcelain', '--untracked-files=no']), ([, out]) => !out.trim()),
        merging: () => Effect.map(rev('MERGE_HEAD'), (merge) => merge !== ''),
      };
    };

    const open = (
      path: string,
      inside: Inside | null = null,
      base = dirname(path),
    ): Effect.Effect<Checkout, Fails | CompanionsNotPlain | CompanionsNoCheckout> =>
      Effect.gen(function* opening() {
        const rel = relative(base, path);
        if (!rel || rel.startsWith('..') || isAbsolute(rel)) return yield* new Failed(`${path} is not below ${base}`);
        let uid = 0;
        for (const sub of [rel, join(rel, '.git')]) {
          const seen = yield* Effect.try({
            try: () => {
              using folder = new SafeFolder(base, sub);
              return sub === rel ? folder.stat().uid : undefined;
            },
            catch: (error) => error as NodeJS.ErrnoException,
          }).pipe(
            Effect.catch((error): Effect.Effect<never, CompanionsNotPlain | CompanionsNoCheckout> =>
              error.code === 'ENOTDIR' || error.code === 'ELOOP'
                ? Effect.fail(
                    new CompanionsNotPlain({
                      message: `${join(base, sub)} is not a plain folder (a part of it is a link or a file)`,
                    }),
                  )
                : error.code === 'ENOENT'
                  ? Effect.fail(new CompanionsNoCheckout({ message: 'no checkout yet' }))
                  : Effect.die(error),
            ),
          );
          if (seen !== undefined) uid = seen;
        }
        return checkoutOf(path, uid, inside, base, rel);
      });

    // the owner can open `path` (every folder above it lets them through)
    const reaches = (path: string, uid: number): Effect.Effect<boolean, Fails> =>
      Effect.map(
        util.run(['setpriv', `--reuid=${uid}`, `--regid=${uid}`, '--clear-groups', '--', 'test', '-x', path], {
          check: false,
        }),
        ([rc]) => rc === 0,
      );

    const reachable = <A, E, R>(
      path: string,
      uid: number,
      fn: (where: string) => Effect.Effect<A, E, R>,
      base = dirname(path),
    ): Effect.Effect<A, E | Fails, R> =>
      Effect.gen(function* reaching() {
        const root = yield* util.isRoot;
        if (!root || uid === 0 || (yield* reaches(path, uid))) return yield* fn(path);
        return yield* Effect.acquireUseRelease(
          Effect.gen(function* mounting() {
            const checkout = yield* Effect.sync(() => new SafeFolder(base, relative(base, path)));
            const view = yield* Effect.sync(() => {
              mkdirSync(views, { recursive: true, mode: 0o755 });
              chmodSync(views, 0o755);
              const made = mkdtempSync(join(views, 'checkout-'));
              chmodSync(made, 0o755);
              return made;
            });
            yield* util.run(['mount', '--bind', checkout.proc, view]).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  checkout.close();
                }),
              ),
            );
            return { checkout, view };
          }),
          ({ view }) => fn(view),
          ({ checkout, view }) =>
            Effect.gen(function* unmounting() {
              yield* Effect.ignore(util.run(['umount', '--lazy', view], { check: false }));
              yield* Effect.sync(() => {
                try {
                  rmdirSync(view);
                } catch {
                  // still busy: the lazy unmount finishes it
                }
                checkout.close();
              });
            }),
        );
      });

    return { open, reachable };
  }

  static layer: Layer.Layer<CompanionsCheckoutService, never, Util | CompanionsBuildService> = Layer.effect(
    CompanionsCheckoutService,
    Effect.gen(function* made() {
      return CompanionsCheckoutService.of(CompanionsCheckoutService.make(yield* Util, yield* CompanionsBuildService));
    }),
  );
}
