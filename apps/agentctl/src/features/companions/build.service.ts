// The companion template: the companion's part of apps/backend (its entry file and every file that reaches through its
// imports) with the workspace packages it imports under packages/, and a root package.json that makes them one
// workspace: a checkout is self-contained, so `companion test <name>` runs inside the agent.
import { importGraph } from '@agentlab/platform/imports';
import { workspaceMembers } from '@agentlab/platform/workspace';
import { Context, Effect, Layer } from 'effect';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { Failed } from '@/core/errors.ts';
import { Treehash, type TreehashApi } from '@/core/treehash.ts';
import { REPO, Util, type UtilApi } from '@/core/util.ts';
import { StacksImagesService, type StacksImages } from '@/features/stacks/index.ts';
import type { Fails } from '@/core/utils/calling.ts';
import {
  AGENTCTL_PRELOAD,
  BACKEND,
  ENTRY,
  keep,
  manifestText,
  MIGRATIONS,
  NOT_SHIPPED,
  packageOf,
  PREBUILT,
  README,
  SUPPORT,
  TEST_GUARD,
  TEST_FIXTURES,
  TEST_SUPPORT,
  testFiles,
  TESTS,
  type Manifest,
  type Parts,
} from './utils/template.ts';

export interface CompanionsBuild {
  copyTree(src: string, dst: string): Effect.Effect<void>;
  // the template tree in `dst`: the release's prebuilt copy, else assembled from the companion's files and its packages
  writeTemplate(dst: string): Effect.Effect<void>;
  parts(repo?: string): Effect.Effect<Parts>;
  // a hash of everything the prebuilt template is made of: the repo's lock, the companion's files and tests, the packages
  // they import, the README, this file (how it is assembled) and the Bun that cuts the lock
  templateKey(repo?: string): Effect.Effect<string>;
  // the release's prebuilt template (the launcher builds it with the release): the assembled tree plus its bun.lock, cut
  // from the repo's own lock so it holds the same versions. The companion image installs from this same lock, so a
  // checkout that keeps it runs on the image's node_modules. The previous release's when none of that changed
  // (`previous` is its template folder), kept beside it with the key it was made under
  prebuild(dst: string, previous?: string | null): Effect.Effect<'built' | 'reused', Fails>;
  // what a checkout's template commits are named after: the release's tag, else 'dev'
  version(): Effect.Effect<string, Fails>;
}

export class CompanionsBuildService extends Context.Service<CompanionsBuildService, CompanionsBuild>()(
  'agentlab/companions/CompanionsBuildService',
) {
  static make(util: UtilApi, treehash: TreehashApi, images: StacksImages): CompanionsBuild {
    const copyTree = (src: string, dst: string): Effect.Effect<void> =>
      Effect.sync(() => {
        cpSync(src, dst, { recursive: true, filter: keep, verbatimSymlinks: true });
      });

    const parts = (repo: string = REPO): Effect.Effect<Parts> =>
      Effect.gen(function* partsOf() {
        const graph = yield* Effect.sync(() => importGraph(repo));
        const code = graph.reach([ENTRY]).filter((f) => f.startsWith(`${BACKEND}/`));
        const own = new Set(code);
        const supportFiles = (dir: string): string[] =>
          existsSync(join(repo, dir))
            ? readdirSync(join(repo, dir), { recursive: true, encoding: 'utf8' })
                .filter((f) => f.endsWith('.ts') && !f.split('/').includes('node_modules'))
                .map((f) => `${dir}/${f}`)
            : [];
        // the companion's own support is copied whole, so what it imports ships: the packages too
        const companionSupport = yield* Effect.sync(() => supportFiles(TEST_SUPPORT));
        const reachedBySupport = graph.reach(companionSupport);
        const packages = yield* images.memberDirs(repo, [
          ...new Set([...graph.reach([ENTRY]), ...reachedBySupport].map(packageOf).filter(Boolean)),
        ]);
        const inside = new Set(packages);
        const shared = new Set<string>();
        const tests = yield* Effect.sync(() =>
          testFiles(readdirSync(join(repo, TESTS), { recursive: true, encoding: 'utf8' })),
        );
        // a file the template ships: the companion's own code, a package it imports, or a test file (the shared ones
        // are copied below); another app's code or a script is not there
        const shipped = (f: string): boolean =>
          f.startsWith(`${BACKEND}/`) ? own.has(f) : packageOf(f) ? inside.has(packageOf(f)) : f.startsWith('tests/');
        const share = (root: string): void => {
          const reached = graph.reach([root]);
          if (!reached.every(shipped)) return;
          for (const f of reached) if (f.startsWith('tests/') && !f.startsWith(`${TEST_SUPPORT}/`)) shared.add(f);
        };
        for (const test of tests) if (!NOT_SHIPPED.includes(test)) share(test);
        // a companion's own tests use the support files too: each ships with what it imports, when all of that ships
        for (const f of SUPPORT.flatMap(supportFiles)) if (!f.startsWith(`${TEST_SUPPORT}/`)) share(f);
        for (const f of reachedBySupport)
          if (f.startsWith('tests/') && !f.startsWith(`${TEST_SUPPORT}/`)) shared.add(f);
        const versions = (
          JSON.parse(yield* Effect.sync(() => readFileSync(join(repo, BACKEND, 'package.json'), 'utf8'))) as Manifest
        ).dependencies;
        const names = new Map(workspaceMembers(repo).map((m) => [m.dir, m.name]));
        const dependencies: Record<string, string> = {};
        for (const dir of packages) dependencies[names.get(dir) ?? dir] = 'workspace:*';
        for (const name of graph.packages([...code, ...shared, ...companionSupport])) {
          const version = versions?.[name];
          if (version) dependencies[name] = version;
        }
        return { code, packages, tests: [...shared].sort(), dependencies };
      });

    const templateKey = (repo: string = REPO): Effect.Effect<string> =>
      Effect.gen(function* keying() {
        const p = yield* parts(repo);
        const here = relative(REPO, import.meta.path);
        return yield* treehash.hashTree(
          repo,
          [
            ...p.code,
            README,
            `${BACKEND}/package.json`,
            'bunfig.toml',
            'bun.lock',
            ...TEST_GUARD,
            ...p.tests,
            TEST_SUPPORT,
            TEST_FIXTURES,
            MIGRATIONS,
            ...p.packages,
            here,
          ],
          ['template', Bun.version],
        );
      });

    // the companion's files at the paths they have in the repo (the tests reach its code through #backend/*, which the
    // root package.json maps to apps/backend, and each other through #tests/*), the packages they import under
    // packages/, one workspace with the repo's install and test settings
    const assemble = (dst: string): Effect.Effect<void> =>
      Effect.gen(function* assembling() {
        const p = yield* parts(REPO);
        const put = (rel: string, as = rel): Effect.Effect<void> =>
          Effect.sync(() => {
            mkdirSync(dirname(join(dst, as)), { recursive: true });
            cpSync(join(REPO, rel), join(dst, as));
          });
        for (const f of [...p.code, ...p.tests, ...TEST_GUARD]) yield* put(f);
        yield* Effect.sync(() => {
          const bunfig = readFileSync(join(REPO, 'bunfig.toml'), 'utf8');
          writeFileSync(join(dst, 'bunfig.toml'), bunfig.replace(`, "${AGENTCTL_PRELOAD}"`, ''));
        });
        yield* put(README, 'README.md');
        yield* copyTree(join(REPO, TEST_SUPPORT), join(dst, TEST_SUPPORT));
        yield* copyTree(join(REPO, TEST_FIXTURES), join(dst, TEST_FIXTURES));
        // the migrations the database code reads by path, which no import reaches
        const databases = yield* Effect.sync(() =>
          readdirSync(join(REPO, MIGRATIONS), { withFileTypes: true }).filter((e) => e.isDirectory()),
        );
        for (const { name } of databases) yield* copyTree(join(REPO, MIGRATIONS, name), join(dst, MIGRATIONS, name));
        for (const dir of p.packages) yield* copyTree(join(REPO, dir), join(dst, dir));
        yield* Effect.sync(() => {
          writeFileSync(
            join(dst, 'package.json'),
            manifestText({
              name: '@agentlab/companion',
              private: true,
              type: 'module',
              workspaces: [BACKEND, ...p.packages],
              imports: { '#backend/*': `./${BACKEND}/*`, '#tests/*': './tests/*', '#packages/*': './packages/*' },
            }),
          );
          // the code imports itself through `@/` (src/), which Bun reads from the nearest tsconfig.json
          writeFileSync(
            join(dst, BACKEND, 'tsconfig.json'),
            manifestText({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
          );
          writeFileSync(
            join(dst, BACKEND, 'package.json'),
            manifestText({ name: '@agentlab/backend', private: true, type: 'module', dependencies: p.dependencies }),
          );
        });
      });

    return {
      copyTree,
      writeTemplate: (dst) =>
        Effect.gen(function* writing() {
          if (yield* util.isDir(PREBUILT)) {
            yield* copyTree(PREBUILT, dst);
            return;
          }
          yield* assemble(dst);
        }),
      parts,
      templateKey,
      prebuild: (dst, previous = null) =>
        Effect.gen(function* building() {
          const key = yield* templateKey();
          yield* Effect.sync(() => {
            rmSync(dst, { recursive: true, force: true });
          });
          if (previous && (yield* util.readText(`${previous}.key`))?.trim() === key && (yield* util.isDir(previous))) {
            yield* Effect.sync(() => {
              cpSync(previous, dst, { recursive: true, verbatimSymlinks: true });
              writeFileSync(`${dst}.key`, `${key}\n`);
            });
            return 'reused' as const;
          }
          yield* assemble(dst);
          yield* Effect.sync(() => {
            cpSync(join(REPO, 'bun.lock'), join(dst, 'bun.lock'));
          });
          const [rc, out] = yield* util.run([process.execPath, 'install', '--lockfile-only', '--silent'], {
            check: false,
            cwd: dst,
          });
          if (rc) return yield* new Failed(`the companion template's bun.lock: ${out.trim().slice(-300)}`);
          yield* Effect.sync(() => {
            writeFileSync(`${dst}.key`, `${key}\n`);
          });
          return 'built' as const;
        }),
      version: () =>
        Effect.map(
          util.run(['git', '-C', REPO, 'describe', '--tags', '--always', '--dirty'], { check: false }),
          ([rc, out]) => (rc === 0 && out.trim() ? out.trim() : 'dev'),
        ),
    };
  }

  static layer: Layer.Layer<CompanionsBuildService, never, Util | Treehash | StacksImagesService> = Layer.effect(
    CompanionsBuildService,
    Effect.gen(function* made() {
      return CompanionsBuildService.of(
        CompanionsBuildService.make(yield* Util, yield* Treehash, yield* StacksImagesService),
      );
    }),
  );
}
