// What the CLI tells the person: a few plain progress lines, and one-line results. It never asks anything.
import { writeErr, writeOut } from '@agentlab/platform/io/stdio';
import { Context, Effect, Layer } from 'effect';

export class Say extends Context.Service<
  Say,
  {
    readonly say: (line: string) => Effect.Effect<void>;
    // a failure: the line on stderr and exit code 1
    readonly fail: (line: string) => Effect.Effect<void>;
  }
>()('agentlab/local/Say', {
  make: Effect.succeed({
    say: (line) =>
      Effect.sync(() => {
        writeOut(`${line}\n`);
      }),
    fail: (line) =>
      Effect.sync(() => {
        writeErr(`agentlab-local: ${line}\n`);
        process.exitCode = 1;
      }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
