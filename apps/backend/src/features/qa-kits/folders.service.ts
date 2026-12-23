// What is on the agent's disk: each repository's kit under its home, and its old reviews in the companions' outboxes.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  isReviewFolder,
  KIT_FILES,
  kitFolder,
  KITS,
  parseKitManifest,
  REVIEW_NOTES,
  type KitManifest,
} from '@agentlab/platform/review/kit';
import { readText } from '@agentlab/platform/files';
import { Context, Effect, Layer } from 'effect';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { pathExists } from '@/core/files.ts';

export interface Kit {
  modifiedMs: number; // the folder's
  manifest: KitManifest | undefined; // undefined: no kit.json, or one that is not one
}

const names = (folder: string): string[] =>
  statSync(folder, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(folder) : [];

export class QaKitsFoldersService extends Context.Service<
  QaKitsFoldersService,
  {
    readonly workspace: string;
    // the repository's kit folder; one already there under another case is the same kit
    readonly dir: (repo: string) => string;
    readonly read: (folder: string) => Kit | undefined;
    // whether a chat that started at `sinceMs` made a kit in `folder`: a valid kit.json of that time beside its up.sh
    readonly madeSince: (folder: string, sinceMs: number) => boolean;
    // how many reviews of the repository left something to learn from
    readonly oldReviews: (repo: string) => number;
  }
>()('agentlab/qa-kits/QaKitsFoldersService') {
  static make(home: string, workspace: string): Context.Service.Shape<typeof QaKitsFoldersService> {
    const kits = join(home, KITS);
    const read = (folder: string): Kit | undefined => {
      const stat = statSync(folder, { throwIfNoEntry: false });
      const manifest = parseKitManifest(readText(join(folder, KIT_FILES.manifest)) ?? '');
      if (!stat || (!manifest && !pathExists(join(folder, KIT_FILES.up)))) return undefined;
      return { modifiedMs: Math.round(stat.mtimeMs), manifest };
    };
    return {
      workspace,
      dir: (repo) => {
        const name = kitFolder(repo);
        const found = names(kits).find((n) => n.toLowerCase() === name.toLowerCase());
        return join(kits, found ?? name);
      },
      read,
      madeSince: (folder, sinceMs) => {
        const made = read(folder)?.manifest?.made;
        return made !== undefined && made >= sinceMs && pathExists(join(folder, KIT_FILES.up));
      },
      oldReviews: (repo) => {
        const companions = join(workspace, '.companion');
        const folders = names(companions).filter((name) =>
          statSync(join(companions, name), { throwIfNoEntry: false })?.isDirectory(),
        );
        return folders.reduce((found, companion) => {
          const outbox = join(companions, companion, 'outbox');
          const reviews = names(outbox).filter(
            (name) => isReviewFolder(repo, name) && REVIEW_NOTES.some((note) => pathExists(join(outbox, name, note))),
          );
          return found + reviews.length;
        }, 0);
      },
    };
  }

  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* layer() {
      const ctx = yield* AgentCtx;
      return QaKitsFoldersService.make(ctx.env.home, ctx.env.workspace);
    }),
  );
}
