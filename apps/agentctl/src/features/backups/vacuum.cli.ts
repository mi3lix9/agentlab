// One database in an agent's folder copied for a backup, run as a child of `agentctl backup run` (copy.service.ts copyDb).
// Usage: bun vacuum.cli.ts <base> <rel> <dst> <busy seconds>
import { errorText } from '@agentlab/platform/utils/text';
import { Cause, Context, Effect, Layer } from 'effect';
import { BackupsSqliteService } from './sqlite.service.ts';
import { BackupsVacuumService, type BackupsVacuum } from './vacuum.service.ts';

export interface BackupsVacuumCliApi {
  // the copy's run: 0, or 1 with what went wrong on `err`
  run(args: string[], err: (text: string) => void): Effect.Effect<number>;
}

export class BackupsVacuumCli extends Context.Service<BackupsVacuumCli, BackupsVacuumCliApi>()(
  'agentlab/backups/BackupsVacuumCli',
) {
  static make(vacuum: BackupsVacuum): BackupsVacuumCliApi {
    return {
      run: (args, err) => {
        const [base = '', rel = '', dst = '', busy = ''] = args;
        return vacuum.copyAgentDb(base, rel, dst, Number(busy)).pipe(
          Effect.as(0),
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

  static layer: Layer.Layer<BackupsVacuumCli, never, BackupsVacuumService> = Layer.effect(
    BackupsVacuumCli,
    Effect.gen(function* made() {
      return BackupsVacuumCli.of(BackupsVacuumCli.make(yield* BackupsVacuumService));
    }),
  );
}

if (import.meta.main) {
  const live = BackupsVacuumCli.layer.pipe(
    Layer.provide(BackupsVacuumService.layer.pipe(Layer.provide(BackupsSqliteService.layer))),
  );
  const program = Effect.gen(function* main() {
    const cli = yield* BackupsVacuumCli;
    const code = yield* cli.run(process.argv.slice(2), (text) => process.stderr.write(text));
    process.exit(code);
  }).pipe(Effect.provide(live));
  void Effect.runPromise(program);
}
