// What changed in a folder of secret files is told by their fingerprints: {relative path: sha256} of every file under it,
// hidden entries and .tmp files left out, a linked folder not walked.
import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { sha256Hex } from '@agentlab/platform/utils/hash';
import { Context, Effect, Layer } from 'effect';
import { whyOf } from '@/core/errors.ts';
import { SecretApplyFailed } from './errors.ts';

export class SecretsFingerprintsService extends Context.Service<
  SecretsFingerprintsService,
  {
    readonly of: (root: string) => Effect.Effect<Record<string, string>, SecretApplyFailed>;
  }
>()('agentlab/secrets/SecretsFingerprintsService', {
  make: Effect.sync(() => {
    // a folder that cannot be read has nothing in it
    const entries = (folder: string): Effect.Effect<string[]> =>
      Effect.try({ try: () => readdirSync(folder).sort(), catch: () => undefined }).pipe(
        Effect.orElseSucceed((): string[] => []),
      );
    // an entry that cannot be looked at is left out, as a linked folder is
    const kindOf = (full: string): Effect.Effect<'folder' | 'file' | 'skip'> =>
      Effect.try({
        try: () => {
          const own = lstatSync(full);
          if (own.isDirectory()) return 'folder' as const;
          return own.isSymbolicLink() && statSync(full).isDirectory() ? ('skip' as const) : ('file' as const);
        },
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => 'skip' as const));
    const walk = (root: string, folder: string, out: Record<string, string>): Effect.Effect<void, SecretApplyFailed> =>
      Effect.gen(function* walking() {
        for (const name of yield* entries(folder)) {
          if (name.startsWith('.')) continue;
          const full = join(folder, name);
          const kind = yield* kindOf(full);
          if (kind === 'folder') yield* walk(root, full, out);
          else if (kind === 'file' && !name.endsWith('.tmp'))
            out[relative(root, full).split(sep).join('/')] = yield* Effect.try({
              try: () => sha256Hex(readFileSync(full)),
              catch: (cause) => new SecretApplyFailed({ why: whyOf(cause) }),
            });
        }
      });
    return {
      of: (root: string) =>
        Effect.suspend(() => {
          const out: Record<string, string> = {};
          return Effect.as(walk(root, root, out), out);
        }),
    };
  }),
}) {
  static readonly layer: Layer.Layer<SecretsFingerprintsService> = Layer.effect(this, this.make);
}
