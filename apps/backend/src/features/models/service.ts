// What each model tier runs on for this agent (@agentlab/t3 derives them from T3), the owner's settings, and the
// agent's instructions kept in step: when either changes, the file agent-config reads is rewritten and the notes with it.
import type { ModelSettings, ModelsView } from '@agentlab/core/models';
import { T3 } from '@agentlab/t3';
import { Context, Effect, Layer } from 'effect';
import { ModelsFilesService } from './files.service.ts';
import { ModelsNotesService } from './notes.service.ts';

export class ModelsService extends Context.Service<
  ModelsService,
  {
    readonly view: Effect.Effect<ModelsView>;
    // the settings saved whole -> the view after
    readonly save: (settings: ModelSettings) => Effect.Effect<ModelsView>;
    // resolves the tiers again when T3's settings or manifest or the owner's settings changed, and refreshes the
    // agent's notes when what they say differs from what was last written
    readonly follow: Effect.Effect<void>;
  }
>()('agentlab/models/ModelsService', {
  make: Effect.gen(function* make() {
    const t3 = yield* T3;
    const repo = yield* ModelsFilesService;
    const notes = yield* ModelsNotesService;
    const view = Effect.gen(function* view() {
      return { tiers: (yield* t3.tiers) ?? null, settings: yield* repo.settings };
    });
    const follow = Effect.gen(function* follow() {
      const now = yield* view;
      const last = yield* repo.written;
      if (last === undefined || JSON.stringify(last) === JSON.stringify(now)) return;
      yield* repo.write(now);
      yield* notes.refresh;
    });
    return {
      view,
      save: (settings) =>
        Effect.gen(function* save() {
          yield* repo.save(settings);
          yield* follow;
          return yield* view;
        }),
      follow,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
