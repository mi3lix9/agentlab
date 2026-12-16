// Building the agent commands into a release: each one's bundle, or the previous release's when its inputs are the same.
import { importedFiles } from '@agentlab/platform/imports';
import { workspaceMembers } from '@agentlab/platform/workspace';
import { Context, Effect, Layer } from 'effect';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Failed, Util, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { Treehash, type TreehashApi } from '@/core/treehash.ts';
import { BUILDER, isCommandFile, recordedKeys, WORKSPACE_FILES, type Built } from './utils/commands.ts';
import { BIN, COMMAND_ENTRIES as ENTRIES, COMMANDS_KEY } from './utils/layout.ts';

export interface StacksCommands {
  // the commands of a release: one per entry file of the agent tools
  commandNames(release: string): Effect.Effect<string[]>;
  // what each command is bundled from, hashed
  commandKeys(release: string): Effect.Effect<Record<string, string>>;
  // the commands into `<release>/bin`: each bundle by the Bun the release runs, with the shebang the agent image's own
  // Bun has; a command whose key is the previous release's takes that release's bundle (and its source map) as it is
  build(release: string, previous: string | null, bun: string): Effect.Effect<Built, Failed | TimeoutExpired>;
}

export class StacksCommandsService extends Context.Service<StacksCommandsService, StacksCommands>()(
  'agentlab/stacks/StacksCommandsService',
) {
  static make(util: UtilApi, treehash: TreehashApi): StacksCommands {
    const commandNames = (release: string): Effect.Effect<string[]> =>
      Effect.sync(() => {
        const folder = join(release, ENTRIES);
        if (!existsSync(folder)) return [];
        return readdirSync(folder)
          .filter(isCommandFile)
          .map((f) => f.slice(0, -3))
          .toSorted();
      });

    const commandKeys = (release: string): Effect.Effect<Record<string, string>> =>
      Effect.gen(function* keying() {
        const manifests = (yield* Effect.sync(() => workspaceMembers(release))).map((m) => `${m.dir}/package.json`);
        const bun = (yield* util.readText(join(release, '.bun-version')))?.trim() ?? '';
        const out: Record<string, string> = {};
        for (const name of yield* commandNames(release)) {
          const files = yield* Effect.sync(() => importedFiles(release, [`${ENTRIES}/${name}.ts`]));
          out[name] = yield* treehash.hashTree(
            release,
            [...WORKSPACE_FILES, ...manifests, ...files],
            ['command', name, bun],
          );
        }
        return out;
      });

    const build = (
      release: string,
      previous: string | null,
      bun: string,
    ): Effect.Effect<Built, Failed | TimeoutExpired> =>
      Effect.gen(function* building() {
        const out = join(release, BIN);
        const keys = yield* commandKeys(release);
        const before = previous ? recordedKeys(yield* util.loadObject(join(previous, COMMANDS_KEY))) : {};
        yield* Effect.sync(() => {
          rmSync(out, { recursive: true, force: true });
          mkdirSync(out, { recursive: true });
        });
        const todo: string[] = [];
        let reused = 0;
        for (const [name, key] of Object.entries(keys)) {
          const old = previous ? join(previous, BIN) : '';
          if (before[name] === key && existsSync(join(old, name))) {
            yield* Effect.sync(() => {
              cpSync(join(old, name), join(out, name));
              if (existsSync(join(old, `${name}.map`))) cpSync(join(old, `${name}.map`), join(out, `${name}.map`));
            });
            reused++;
          } else {
            todo.push(name);
          }
        }
        if (todo.length) yield* util.run([bun, BUILDER, out, ...todo], { cwd: release });
        const names = Object.keys(keys);
        const missing = names.filter((name) => !existsSync(join(out, name)));
        if (!names.length || missing.length) {
          return yield* new Failed(`the agent commands' build left ${missing.join(', ') || 'nothing'} out of ${out}`);
        }
        yield* Effect.sync(() => {
          writeFileSync(join(release, COMMANDS_KEY), `${JSON.stringify(keys)}\n`);
        });
        return { count: names.length, built: todo.length, reused };
      });

    return { commandNames, commandKeys, build };
  }

  static layer: Layer.Layer<StacksCommandsService, never, Util | Treehash> = Layer.effect(
    StacksCommandsService,
    Effect.gen(function* made() {
      return StacksCommandsService.of(StacksCommandsService.make(yield* Util, yield* Treehash));
    }),
  );
}
