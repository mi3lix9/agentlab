// How a release folder is built after its install: the web app, the agent commands and the marker that says containers
// may mount it. The launcher runs it (release.cli.ts); what it is built from is utils/release.ts.
import { workspaceMembers } from '@agentlab/platform/workspace';
import { Context, Effect, Layer } from 'effect';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Treehash, type TreehashApi } from '@/core/treehash.ts';
import { Failed, Util, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { StacksCommandsService, type StacksCommands } from './commands.service.ts';
import { LAYOUT, LAYOUT_FILE, STATIC, WEB_KEY } from './utils/layout.ts';
import { finished, GZIP_OVER, gzippable, ROOT_FILES, WEB_FOLDERS } from './utils/release.ts';

export interface StacksRelease {
  // a hash of everything the web app is built from: the lock, each member's manifest and the three folders
  webKey(dir: string): Effect.Effect<string>;
  // each script, style and icon over 1 KB gzipped once beside itself: the hub sends the .gz as it is
  precompress(dist: string): Effect.Effect<void>;
  // the web app's bundle into `<release>/apps/hub/static`: the previous release's when nothing it is built from changed,
  // else built in a scratch folder beside the release (its dev dependencies stay out of the release's install)
  buildWeb(
    release: string,
    previous: string | null,
    bun: string,
  ): Effect.Effect<'reused' | 'built', Failed | TimeoutExpired>;
  // what the launcher does to a release after its install: the web app, the agent commands, and the marker that says
  // containers may mount it
  finish(release: string, previous: string | null, bun?: string): Effect.Effect<string, Failed | TimeoutExpired>;
}

export class StacksReleaseService extends Context.Service<StacksReleaseService, StacksRelease>()(
  'agentlab/stacks/StacksReleaseService',
) {
  static make(util: UtilApi, treehash: TreehashApi, commands: StacksCommands): StacksRelease {
    const webKey = (dir: string): Effect.Effect<string> =>
      Effect.gen(function* keying() {
        const manifests = (yield* Effect.sync(() => workspaceMembers(dir))).map((m) => `${m.dir}/package.json`);
        return yield* treehash.hashTree(dir, [...ROOT_FILES, ...manifests, ...WEB_FOLDERS], 'web');
      });

    const precompress = (dist: string): Effect.Effect<void> =>
      Effect.sync(() => {
        for (const entry of readdirSync(dist, { recursive: true, withFileTypes: true })) {
          if (!entry.isFile() || !gzippable(entry.name)) continue;
          const path = join(entry.parentPath, entry.name);
          if (statSync(path).size <= GZIP_OVER) continue;
          writeFileSync(`${path}.gz`, gzipSync(readFileSync(path), { level: 9 }));
        }
      });

    const buildWeb = (
      release: string,
      previous: string | null,
      bun: string,
    ): Effect.Effect<'reused' | 'built', Failed | TimeoutExpired> =>
      Effect.gen(function* building() {
        const key = yield* webKey(release);
        const target = join(release, STATIC);
        if (
          previous &&
          (yield* util.readText(join(previous, WEB_KEY)))?.trim() === key &&
          (yield* util.isFile(join(previous, STATIC, 'index.html')))
        ) {
          yield* Effect.sync(() => {
            cpSync(join(previous, STATIC), target, { recursive: true });
            writeFileSync(join(release, WEB_KEY), `${key}\n`);
          });
          return 'reused';
        }
        const scratch = `${release}.web`;
        yield* Effect.sync(() => {
          rmSync(scratch, { recursive: true, force: true });
          mkdirSync(scratch, { recursive: true });
        });
        yield* Effect.gen(function* scratching() {
          yield* Effect.sync(() => {
            for (const file of [...ROOT_FILES, ...workspaceMembers(release).map((m) => `${m.dir}/package.json`)]) {
              mkdirSync(join(scratch, file, '..'), { recursive: true });
              cpSync(join(release, file), join(scratch, file));
            }
            for (const folder of WEB_FOLDERS) {
              cpSync(join(release, folder), join(scratch, folder), {
                recursive: true,
                filter: (src) => !src.split('/').includes('node_modules'),
              });
            }
          });
          yield* util.run([bun, 'install', '--frozen-lockfile', '--silent', '--filter', '@agentlab/web'], {
            cwd: scratch,
          });
          const web = join(scratch, 'apps', 'web');
          yield* util.run([bun, '--bun', 'vite', 'build', '--logLevel', 'warn'], { cwd: web });
          const dist = join(web, 'dist');
          if (!(yield* util.isFile(join(dist, 'index.html'))))
            return yield* new Failed(`the web app's build left no ${dist}/index.html`);
          yield* precompress(dist);
          yield* Effect.sync(() => {
            rmSync(target, { recursive: true, force: true });
            cpSync(dist, target, { recursive: true });
          });
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              rmSync(scratch, { recursive: true, force: true });
            }),
          ),
        );
        yield* Effect.sync(() => {
          writeFileSync(join(release, WEB_KEY), `${key}\n`);
        });
        return 'built';
      });

    const finish = (
      release: string,
      previous: string | null,
      bun: string = process.execPath,
    ): Effect.Effect<string, Failed | TimeoutExpired> =>
      Effect.gen(function* finishing() {
        if (!existsSync(join(release, 'package.json'))) return yield* new Failed(`${release} is not a release folder`);
        const web = yield* buildWeb(release, previous, bun);
        const built = yield* commands.build(release, previous, bun);
        yield* Effect.sync(() => {
          writeFileSync(join(release, LAYOUT_FILE), `${LAYOUT}\n`);
        });
        return finished(web, built.count, built.built, built.reused);
      });

    return { webKey, precompress, buildWeb, finish };
  }

  static layer: Layer.Layer<StacksReleaseService, never, Util | Treehash | StacksCommandsService> = Layer.effect(
    StacksReleaseService,
    Effect.gen(function* made() {
      return StacksReleaseService.of(
        StacksReleaseService.make(yield* Util, yield* Treehash, yield* StacksCommandsService),
      );
    }),
  );
}
