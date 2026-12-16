// The `companion` command (utils/companion-command.ts has what each of its commands does): its run, as an Effect.
import { Context, Effect, Layer } from 'effect';
import { Command } from './utils/companion-command.ts';
import { run, type Deps } from './utils/command.ts';

export class CompanionsCli extends Context.Service<
  CompanionsCli,
  {
    // what the command exits with (an Exit's code, its message on `err`; 0; or the usage's 2)
    readonly run: (deps: Deps, argv: readonly string[], err: (text: string) => void) => Effect.Effect<number>;
  }
>()('agentlab/companions/CompanionsCli', {
  make: Effect.succeed({
    run: (deps, argv, err) => Effect.promise(() => run(new Command(deps), argv, err)),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
