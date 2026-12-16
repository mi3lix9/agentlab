// `agentctl secret set <name>`: value from stdin only, never argv, written to the file agentlab reads.
import { Context, Effect, Layer } from 'effect';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { AGENT_UID, Failed, OUT, Util, type UtilApi } from '@/core/util.ts';
import { SecretsInputService, type SecretsInput } from './input.service.ts';
import { known, unknownMessage, type SecretRow } from './utils/secret.ts';

export interface Secrets {
  // each secret this cluster uses, and whether its file holds something
  readonly listing: (cfg: Cluster) => Effect.Effect<SecretRow[]>;
  // the value of a secret: a hidden prompt at a terminal, else stdin
  readonly readValue: (about: string) => Effect.Effect<string, Failed>;
  // save the secret `name` (needs root) to the file agentlab reads
  readonly setSecret: (cfg: Cluster, name: string) => Effect.Effect<{ name: string; path: string }, Failed>;
}

export class SecretsService extends Context.Service<SecretsService, Secrets>()('agentlab/secrets/SecretsService') {
  static make(util: UtilApi, input: SecretsInput): Secrets {
    const listing = (cfg: Cluster): Effect.Effect<SecretRow[]> =>
      Effect.gen(function* listing() {
        const rows: SecretRow[] = [];
        for (const [name, [about, path]] of known(cfg)) {
          const set = (yield* util.isFile(path)) && (yield* util.fileSize(path)) > 0;
          rows.push({ name, about, set });
        }
        return rows;
      });

    const readValue = (about: string): Effect.Effect<string, Failed> =>
      Effect.gen(function* reading() {
        const atTerminal = (yield* input.isatty) && !OUT.json;
        const value = (
          atTerminal ? yield* input.prompt(`Paste ${about} (hidden), then Enter: `) : yield* input.stdin
        ).trim();
        if (!value)
          return yield* new Failed('no value given: pipe it in, e.g. `agentctl secret set cloudflare-api < token.txt`');
        return value;
      });

    const setSecret = (cfg: Cluster, name: string): Effect.Effect<{ name: string; path: string }, Failed> =>
      Effect.gen(function* setting() {
        yield* util.needRoot('agentctl secret set');
        const secrets = known(cfg);
        const found = secrets.get(name);
        if (!found) return yield* new Failed(unknownMessage(cfg, name, secrets));
        const [about, path] = found;
        const value = yield* readValue(about);
        const owner = name.startsWith('companion/') ? AGENT_UID : 0;
        const folder = dirname(path);
        if (!(yield* util.isDir(folder))) {
          yield* Effect.sync(() => {
            mkdirSync(folder, { recursive: true, mode: 0o700 });
          });
          yield* util.chown(folder, owner);
        }
        yield* util.writeAtomic(path, `${value}\n`, 0o600, { uid: owner, gid: owner });
        yield* util.say(`saved ${about} to ${path}`);
        return { name, path };
      });

    return { listing, readValue, setSecret };
  }

  static layer: Layer.Layer<SecretsService, never, Util | SecretsInputService> = Layer.effect(
    SecretsService,
    Effect.gen(function* made() {
      return SecretsService.of(SecretsService.make(yield* Util, yield* SecretsInputService));
    }),
  );
}
