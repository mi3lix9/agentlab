// The owner's model settings and the view the agent's instructions were last written from, in files: the settings files
// (models: the feature's own; agent: the agent's settings.json, where Token efficiency mode is `token_efficiency`, next
// to code_index; the rtk hook reads it too) and ~/.config/agent/model-tiers.json (the view agent-config renders into
// the instructions). '' for no file: nothing is read or written there. Reads and writes, no rules.
import { ModelsView, type ModelSettings } from '@agentlab/core/models';
import { readJson, writeJsonAtomic } from '@agentlab/platform/files';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { writeSetting } from '@/features/agent-settings/index.ts';
import { readSettings, type SettingsFiles } from './utils/settings.ts';

export type ModelsPaths = SettingsFiles & { readonly notes: string };

export class ModelsFilesService extends Context.Service<
  ModelsFilesService,
  {
    readonly settings: Effect.Effect<ModelSettings>;
    readonly save: (settings: ModelSettings) => Effect.Effect<void>;
    // what the notes were last written from; undefined when nothing is written (no notes file)
    readonly written: Effect.Effect<ModelsView | null | undefined>;
    readonly write: (view: ModelsView) => Effect.Effect<void>;
  }
>()('agentlab/models/ModelsFilesService') {
  static make(files: ModelsPaths) {
    return {
      settings: Effect.sync(() => readSettings(files)),
      save: (settings: ModelSettings) =>
        Effect.sync(() => {
          if (files.models) writeJsonAtomic(files.models, { ...settings, version: 2 });
          if (files.agent) writeSetting(files.agent, 'token_efficiency', settings.enabled);
        }),
      written: Effect.sync(() => (files.notes ? (readJson(files.notes, ModelsView) ?? null) : undefined)),
      write: (view: ModelsView) =>
        Effect.sync(() => {
          if (files.notes) writeJsonAtomic(files.notes, view);
        }),
    };
  }

  static layer(files: ModelsPaths): Layer.Layer<ModelsFilesService> {
    return Layer.succeed(ModelsFilesService, ModelsFilesService.make(files));
  }

  // the agent's: its model settings, its settings.json and the tiers its instructions were written from
  static readonly live = Layer.effect(
    this,
    Effect.map(AgentCtx, ({ paths }) =>
      ModelsFilesService.make({ models: paths.modelSettings, agent: paths.settings, notes: paths.modelTiers }),
    ),
  );
}
