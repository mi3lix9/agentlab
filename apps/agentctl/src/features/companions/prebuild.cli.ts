// The companion template a release carries (dist/companion-template), built by the launcher with the release: the
// previous release's when none of its inputs changed (--previous <the previous release's folder>), or in a folder of
// its own (--to <folder>: CI builds one and runs its tests).
//   prebuild.cli.ts [--previous <release folder> | --to <folder>]
import { errorText } from '@agentlab/platform/utils/text';
import { Cause, Context, Effect, Layer } from 'effect';
import { join, relative, resolve } from 'node:path';
import { Steps } from '@/core/steps.ts';
import { Treehash } from '@/core/treehash.ts';
import { REPO, Util } from '@/core/util.ts';
import { StacksLayer } from '@/features/stacks/index.ts';
import { CompanionsBuildService, type CompanionsBuild } from './build.service.ts';
import { PREBUILT } from './utils/template.ts';

export interface CompanionsPrebuildCliApi {
  // the command's run: 0 (what it did on `out`) or 1 (what went wrong on `err`)
  run(args: string[], out: (text: string) => void, err: (text: string) => void): Effect.Effect<number>;
}

export class CompanionsPrebuildCli extends Context.Service<CompanionsPrebuildCli, CompanionsPrebuildCliApi>()(
  'agentlab/companions/CompanionsPrebuildCli',
) {
  static make(build: CompanionsBuild): CompanionsPrebuildCliApi {
    return {
      run: (args, out, err) => {
        const [flag, value] = args;
        const into = flag === '--to' && value ? resolve(value) : PREBUILT;
        return build.prebuild(into, flag === '--previous' && value ? join(value, relative(REPO, PREBUILT)) : null).pipe(
          Effect.map((made) => {
            out(`companion template ${made}\n`);
            return 0;
          }),
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              err(`${errorText(Cause.squash(cause))}\n`);
              return 1;
            }),
          ),
        );
      },
    };
  }

  static layer: Layer.Layer<CompanionsPrebuildCli, never, CompanionsBuildService> = Layer.effect(
    CompanionsPrebuildCli,
    Effect.gen(function* made() {
      return CompanionsPrebuildCli.of(CompanionsPrebuildCli.make(yield* CompanionsBuildService));
    }),
  );
}

if (import.meta.main) {
  const layers = CompanionsPrebuildCli.layer.pipe(
    Layer.provide(CompanionsBuildService.layer),
    Layer.provide(StacksLayer),
    Layer.provide(Layer.mergeAll(Util.layer, Treehash.layer, Steps.layer)),
  );
  const program = Effect.gen(function* main() {
    const cli = yield* CompanionsPrebuildCli;
    const code = yield* cli.run(
      process.argv.slice(2),
      (text) => process.stdout.write(text),
      (text) => process.stderr.write(text),
    );
    process.exit(code);
  }).pipe(Effect.provide(layers));
  void Effect.runPromise(program);
}
