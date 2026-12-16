// The command the launcher (cli/agentctl, scripts/ci/release.sh) runs to finish a release folder after its install:
//   release.cli.ts finish <release folder> [--previous <release folder>]
import { errorText } from '@agentlab/platform/utils/text';
import { Cause, Context, Effect, Layer } from 'effect';
import { Treehash } from '@/core/treehash.ts';
import { Util } from '@/core/util.ts';
import { StacksCommandsService } from './commands.service.ts';
import { StacksReleaseService, type StacksRelease } from './release.service.ts';

export interface StacksReleaseCliApi {
  // the command's run: 0 (what it did on `out`), 1 (what went wrong on `err`) or 2 (a usage error)
  run(args: string[], out: (text: string) => void, err: (text: string) => void): Effect.Effect<number>;
}

export class StacksReleaseCli extends Context.Service<StacksReleaseCli, StacksReleaseCliApi>()(
  'agentlab/stacks/StacksReleaseCli',
) {
  static make(release: StacksRelease): StacksReleaseCliApi {
    return {
      run: (args, out, err) =>
        Effect.gen(function* running() {
          const [command, folder, flag, previous] = args;
          if (command !== 'finish' || !folder) {
            err('usage: release.cli.ts finish <release folder> [--previous <release folder>]\n');
            return 2;
          }
          return yield* release.finish(folder, flag === '--previous' && previous ? previous : null).pipe(
            Effect.map((text) => {
              out(`${text}\n`);
              return 0;
            }),
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                err(`${errorText(Cause.squash(cause))}\n`);
                return 1;
              }),
            ),
          );
        }),
    };
  }

  static layer: Layer.Layer<StacksReleaseCli, never, StacksReleaseService> = Layer.effect(
    StacksReleaseCli,
    Effect.gen(function* made() {
      return StacksReleaseCli.of(StacksReleaseCli.make(yield* StacksReleaseService));
    }),
  );
}

if (import.meta.main) {
  const live = StacksReleaseCli.layer.pipe(
    Layer.provide(StacksReleaseService.layer.pipe(Layer.provide(StacksCommandsService.layer))),
    Layer.provide(Layer.mergeAll(Util.layer, Treehash.layer)),
  );
  const program = Effect.gen(function* main() {
    const cli = yield* StacksReleaseCli;
    const code = yield* cli.run(
      process.argv.slice(2),
      (text) => process.stdout.write(text),
      (text) => process.stderr.write(text),
    );
    process.exit(code);
  }).pipe(Effect.provide(live));
  void Effect.runPromise(program);
}
