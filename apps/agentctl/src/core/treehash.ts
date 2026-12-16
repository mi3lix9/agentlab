// One hash over the content of files of a tree: an image's inputs (images.ts) and the code a running service loaded
// (reload.ts) are told apart from another's by it.
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';

export interface TreehashApi {
  // what .dockerignore keeps out of the build context: `**/name` anywhere, else that path and what is under it
  ignoredBy(repo: string): Effect.Effect<(rel: string) => boolean>;
  // a hash of `seed` and, for each repo-relative path (a folder: everything under it, in name order), its name, kind and
  // content; a path that is not there counts by its name alone
  hashTree(
    repo: string,
    paths: readonly string[],
    seed?: unknown,
    ignored?: (rel: string) => boolean,
  ): Effect.Effect<string>;
}

export class Treehash extends Context.Service<Treehash, TreehashApi>()('agentlab/Treehash') {
  static make(): TreehashApi {
    const ignoredBy = (repo: string): Effect.Effect<(rel: string) => boolean> =>
      Effect.sync(() => {
        let text = '';
        try {
          text = readFileSync(join(repo, '.dockerignore'), 'utf8');
        } catch {
          // none: nothing is left out
        }
        const rules = text
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        return (rel) =>
          rules.some((r) =>
            r.startsWith('**/') ? rel.split('/').includes(r.slice(3)) : rel === r || rel.startsWith(`${r}/`),
          );
      });

    return {
      ignoredBy,
      hashTree: (repo, paths, seed, ignored) =>
        Effect.gen(function* hashing() {
          const skip = ignored ?? (yield* ignoredBy(repo));
          return yield* Effect.sync(() => {
            const hash = createHash('sha256').update(JSON.stringify(seed ?? ''));
            const add = (rel: string): void => {
              if (skip(rel)) return;
              const path = join(repo, rel);
              let st: ReturnType<typeof lstatSync>;
              try {
                st = lstatSync(path);
              } catch {
                return; // not there: its absence is in the hash by its missing name
              }
              if (st.isDirectory()) {
                for (const entry of readdirSync(path).sort()) add(`${rel}/${entry}`);
                return;
              }
              hash.update(`\0${rel}\0${st.isSymbolicLink() ? 'l' : st.mode & 0o111 ? 'x' : 'f'}\0`);
              hash.update(st.isSymbolicLink() ? readlinkSync(path) : readFileSync(path));
            };
            for (const rel of paths) add(rel);
            return hash.digest('hex').slice(0, 32);
          });
        }),
    };
  }

  static layer: Layer.Layer<Treehash> = Layer.sync(Treehash, () => Treehash.make());
}
