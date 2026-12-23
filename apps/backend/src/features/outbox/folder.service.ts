// An agent's outbox folders on disk, <root>/<task's outbox>/: send.json (what it hands over), review.json (a PR review's
// hand-over) and the files beside them. Reads and writes, no rules.
import { writeFileAtomic } from '@agentlab/platform/files';
import { replaceFile } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

// What a sweep did: folders deleted, the bytes they held, and the folders that stayed because the delete failed.
export interface Swept {
  removed: number;
  bytes: number;
  failed: string[];
}

export interface OutboxFolders {
  readonly root: string;
  readonly box: (outbox: string) => string;
  // deletes each real folder directly under the root that `running` does not name and in which nothing changed since
  // `beforeMs`; a link, inside a folder or in the root, is never followed and nothing outside the root's real path goes
  readonly sweep: (running: ReadonlySet<string>, beforeMs: number) => Effect.Effect<Swept>;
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
    // the newest change (a folder's own too) and the size of everything under `path`, links not followed
    const look = (path: string): { newestMs: number; bytes: number } => {
      const own = lstatSync(path);
      const seen = { newestMs: own.mtimeMs, bytes: own.isFile() ? own.size : 0 };
      if (!own.isDirectory()) return seen;
      for (const name of readdirSync(path)) {
        const inner = look(join(path, name));
        seen.newestMs = Math.max(seen.newestMs, inner.newestMs);
        seen.bytes += inner.bytes;
      }
      return seen;
    };
    return {
      root,
      box: (outbox) => join(root, outbox),
      sweep: (running, beforeMs) =>
        Effect.sync((): Swept => {
          const swept: Swept = { removed: 0, bytes: 0, failed: [] };
          let real: string;
          let names: string[];
          try {
            real = realpathSync(root);
            names = readdirSync(real);
          } catch {
            return swept; // no outbox yet
          }
          for (const name of names) {
            if (running.has(name)) continue;
            const path = join(real, name);
            try {
              if (!lstatSync(path).isDirectory() || !realpathSync(path).startsWith(real + sep)) continue;
              const seen = look(path);
              if (seen.newestMs >= beforeMs) continue;
              rmSync(path, { recursive: true, force: true });
              swept.removed += 1;
              swept.bytes += seen.bytes;
            } catch {
              swept.failed.push(name);
            }
          }
          return swept;
        }),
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
