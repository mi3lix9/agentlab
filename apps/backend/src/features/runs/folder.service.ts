// A run's folder in the agent's files (where its chat leaves its plan and its review): made fresh for a first try and
// emptied of a file once that is taken.
import { mkdirSync, rmSync } from 'node:fs';
import { Context, Effect, Layer } from 'effect';

export class RunsFolderService extends Context.Service<
  RunsFolderService,
  {
    // the folder, made with its parents
    readonly make: (dir: string) => Effect.Effect<void>;
    // the folder and all in it, gone
    readonly clear: (dir: string) => Effect.Effect<void>;
    // one file, gone
    readonly remove: (path: string) => Effect.Effect<void>;
  }
>()('agentlab/runs/RunsFolderService', {
  make: Effect.succeed({
    make: (dir: string) =>
      Effect.sync(() => {
        mkdirSync(dir, { recursive: true });
      }),
    clear: (dir: string) =>
      Effect.sync(() => {
        rmSync(dir, { recursive: true, force: true });
      }),
    remove: (path: string) =>
      Effect.sync(() => {
        rmSync(path, { force: true });
      }),
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
