// An agent's outbox folders on disk, <root>/<task's outbox>/: send.json (what it hands over), review.json (a PR review's
// hand-over) and the files beside them. Reads and writes, no rules.
import { writeFileAtomic } from '@agentlab/platform/files';
import { replaceFile } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface OutboxFolders {
  readonly root: string;
  readonly box: (outbox: string) => string;
  // the parsed JSON file, taken once: send.json deleted (it may hold a password; what it said lives on in the ledger),
  // anything else moved aside; null when missing or still being written
  readonly take: (box: string, name: string) => Effect.Effect<unknown>;
  // what was not taken goes back for the next pass, unless the agent wrote a new send.json meanwhile
  readonly putBack: (box: string, items: readonly unknown[]) => Effect.Effect<void>;
}

export class OutboxFolderService extends Context.Service<OutboxFolderService, OutboxFolders>()(
  'agentlab/outbox/OutboxFolderService',
) {
  static make(root: string): OutboxFolders {
    return {
      root,
      box: (outbox) => join(root, outbox),
      take: (box, name) =>
        Effect.sync((): unknown => {
          const path = join(box, name);
          if (!existsSync(path) || !statSync(path).isFile()) return null;
          let data: unknown;
          try {
            data = JSON.parse(readFileSync(path, 'utf8'));
          } catch {
            return null;
          }
          if (name === 'send.json') rmSync(path, { force: true });
          else replaceFile(path, join(box, `${name.slice(0, -5)}-${BigInt(Date.now()) * 1_000_000n}.json`));
          return data;
        }),
      putBack: (box, items) =>
        Effect.sync(() => {
          if (!existsSync(join(box, 'send.json'))) writeFileAtomic(join(box, 'send.json'), JSON.stringify(items));
        }),
    };
  }

  static layer(root: string): Layer.Layer<OutboxFolderService> {
    return Layer.succeed(OutboxFolderService, OutboxFolderService.make(root));
  }
}
