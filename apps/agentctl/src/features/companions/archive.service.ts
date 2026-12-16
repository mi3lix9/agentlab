// A removed companion's data is archived, never deleted.
import { Context, Effect, Layer } from 'effect';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Util, type Plan, type UtilApi } from '@/core/util.ts';
import { archived } from './utils/archive.ts';
import type { Fails } from '@/core/utils/calling.ts';

export interface CompanionsArchive {
  // move <folder>/<name> to <folder>/.removed/<name>-<date>, kept like every removed companion's data
  archive(folder: string, name: string, plan: Plan): Effect.Effect<void, Fails>;
}

export class CompanionsArchiveService extends Context.Service<CompanionsArchiveService, CompanionsArchive>()(
  'agentlab/companions/CompanionsArchiveService',
) {
  static make(util: UtilApi): CompanionsArchive {
    return {
      archive: (folder, name, plan) =>
        Effect.gen(function* archiving() {
          const src = `${folder}/${name}`;
          if (!(yield* util.isDir(src))) return;
          const dest = archived(folder, name, existsSync);
          yield* Effect.sync(() => {
            mkdirSync(dirname(dest), { recursive: true });
          });
          yield* plan.change(`archive ${src} to ${dest}`, null, util.run(['mv', '--', src, dest]));
        }),
    };
  }

  static layer: Layer.Layer<CompanionsArchiveService, never, Util> = Layer.effect(
    CompanionsArchiveService,
    Effect.gen(function* made() {
      return CompanionsArchiveService.of(CompanionsArchiveService.make(yield* Util));
    }),
  );
}
