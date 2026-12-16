// The companion process's own part in the features it runs: made over its config, it tells them what they reach of the
// process (utils/process.ts: its settings service, the GitHub App's, the agent bridge, the chat apps).
import { Context, Effect, Layer } from 'effect';
import { CompanionConfig, type CompanionConfigOptions } from '@/core/companion-config.ts';
import { attach, settingsAccess } from './utils/process.ts';

export class CompanionsProcessService extends Context.Service<
  CompanionsProcessService,
  { readonly settings: CompanionConfigOptions['settings'] }
>()('agentlab/companions/CompanionsProcessService', {
  make: Effect.gen(function* make() {
    const config = yield* CompanionConfig;
    yield* Effect.sync(() => {
      attach(config);
    });
    return { settings: settingsAccess };
  }),
}) {
  static readonly layer: Layer.Layer<CompanionsProcessService, never, CompanionConfig> = Layer.effect(this, this.make);
}
