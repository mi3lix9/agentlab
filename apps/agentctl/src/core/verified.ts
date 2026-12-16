// What a run found in order, and with which inputs: a later run that sees the same inputs does not look again, for
// a day at most, so each full check still runs daily and whenever one of its inputs changes.
import { Context, Effect, Layer } from 'effect';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from './config.ts';
import { Util, type UtilApi } from './util.ts';

export const MAX_AGE_S = 24 * 3600;
export const BOOT_ID = '/proc/sys/kernel/random/boot_id';

const path = (cfg: Cluster, name: string): string => join(cfg.data, 'state', 'verified', `${name}.json`);

export interface VerifiedApi {
  // a hash over `parts`, and the boot they were seen in: a reboot loses the firewall, the networks and the tasks
  keyOf(...parts: unknown[]): Effect.Effect<string>;
  // whether a run recorded `key` under `name` less than MAX_AGE_S ago
  fresh(cfg: Cluster, name: string, key: string, now?: number): Effect.Effect<boolean>;
  record(cfg: Cluster, name: string, key: string, now?: number): Effect.Effect<void>;
}

export class Verified extends Context.Service<Verified, VerifiedApi>()('agentlab/Verified') {
  static make(util: UtilApi): VerifiedApi {
    return {
      keyOf: (...parts) =>
        Effect.map(util.readText(BOOT_ID), (boot) =>
          createHash('sha256')
            .update(JSON.stringify([boot?.trim() ?? '', ...parts]))
            .digest('hex')
            .slice(0, 32),
        ),
      fresh: (cfg, name, key, now) =>
        Effect.gen(function* checking() {
          const at = now ?? (yield* util.now);
          const got = yield* util.loadObject(path(cfg, name));
          return got['key'] === key && at - Number(got['at'] ?? 0) < MAX_AGE_S;
        }),
      record: (cfg, name, key, now) =>
        Effect.gen(function* recording() {
          const at = now ?? (yield* util.now);
          yield* Effect.sync(() => {
            mkdirSync(join(cfg.data, 'state', 'verified'), { recursive: true });
          });
          yield* util.writeAtomic(path(cfg, name), `${JSON.stringify({ key, at })}\n`);
        }),
    };
  }

  static layer: Layer.Layer<Verified, never, Util> = Layer.effect(
    Verified,
    Effect.gen(function* made() {
      return Verified.of(Verified.make(yield* Util));
    }),
  );
}
