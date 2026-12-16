// Running a program in the agent: its exit code and what it printed. Every tool of the toolbox runs commands through
// this service, so a test can say what they answered.
import { Context, Effect, Layer } from 'effect';
import type { ToolboxFailed } from './errors.ts';
import type { Ran } from './utils/exec.ts';
import { failed } from './utils/failed.ts';

export class ToolboxExecService extends Context.Service<
  ToolboxExecService,
  { readonly run: (cmd: readonly string[]) => Effect.Effect<Ran, ToolboxFailed> }
>()('agentlab/toolbox/ToolboxExecService', {
  make: Effect.sync(() => ({
    run: (cmd: readonly string[]) =>
      Effect.tryPromise({
        try: async () => {
          const proc = Bun.spawn([...cmd], { stdout: 'pipe', stderr: 'inherit', stdin: 'ignore' });
          const stdout = await new Response(proc.stdout).text();
          return { code: await proc.exited, stdout };
        },
        catch: failed('exec'),
      }),
  })),
}) {
  static readonly layer: Layer.Layer<ToolboxExecService> = Layer.effect(this, this.make);
}
