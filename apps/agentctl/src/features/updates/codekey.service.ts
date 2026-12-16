// The key of the files something runs in a release: the reloads tell what moved from it.
import { importedFiles } from '@agentlab/platform/imports';
import { workspaceMembers } from '@agentlab/platform/workspace';
import { Context, Effect, Layer } from 'effect';
import { Treehash, type TreehashApi } from '@/core/treehash.ts';
import { WORKSPACE_FILES, type Runs } from './utils/codekey.ts';

export interface UpdatesCodekey {
  // the key of what `unit` runs in the release folder `dir`: the install's files, every manifest, the files its entry
  // reaches through its imports (the backend's other deploy targets and the packages it does not import are no change)
  // and the folders it reads
  codeKey(dir: string, unit: Runs): Effect.Effect<string>;
}

export class UpdatesCodekeyService extends Context.Service<UpdatesCodekeyService, UpdatesCodekey>()(
  'agentlab/updates/UpdatesCodekeyService',
) {
  static make(treehash: TreehashApi): UpdatesCodekey {
    return {
      codeKey: (dir, unit) =>
        Effect.gen(function* keying() {
          const manifests = yield* Effect.sync(() => workspaceMembers(dir).map((m) => `${m.dir}/package.json`));
          const imported = yield* Effect.sync(() => importedFiles(dir, [unit.entry]));
          return yield* treehash.hashTree(dir, [...WORKSPACE_FILES, ...manifests, ...imported, ...unit.reads], unit.id);
        }),
    };
  }

  static layer: Layer.Layer<UpdatesCodekeyService, never, Treehash> = Layer.effect(
    UpdatesCodekeyService,
    Effect.gen(function* made() {
      return UpdatesCodekeyService.of(UpdatesCodekeyService.make(yield* Treehash));
    }),
  );
}
