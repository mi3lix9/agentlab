// The owner's env file (the variables every chat of the agent starts with): read masked, one value, set, removed or
// imported whole.
import { withLogger, set } from 'evlog/effect';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { importText, load, masked, remove, set as setVar, type Applied } from './utils/envfile.ts';

export class AgentSettingsService extends Context.Service<
  AgentSettingsService,
  {
    readonly value: (key: string) => Effect.Effect<string | null>;
    readonly masked: Effect.Effect<ReturnType<typeof masked>>;
    // the outcome, which says what was refused and how many variables the file has now
    readonly set: (key: string, value: string) => Effect.Effect<Applied>;
    readonly remove: (key: string) => Effect.Effect<Applied>;
    readonly importText: (text: string) => Effect.Effect<Applied>;
  }
>()('agentlab/agent-settings/AgentSettingsService', {
  make: Effect.gen(function* make() {
    const file = (yield* AgentCtx).paths.envFile;
    const applied = (action: string, key: string, done: Applied) =>
      Effect.gen(function* applied() {
        yield* set({ env: { action, key, ok: done.ok, count: done.count } });
        return done;
      }).pipe(withLogger(`settings.${action}`));
    return {
      value: (key) => Effect.sync(() => load(file)[key] ?? null),
      masked: Effect.sync(() => masked(file)),
      set: (key, value) => Effect.suspend(() => applied('set', key, setVar(file, key, value))),
      remove: (key) => Effect.suspend(() => applied('remove', key, remove(file, key))),
      importText: (text) => Effect.suspend(() => applied('import', '', importText(file, text))),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
