// The keys the service answers to, as they are on disk: the control key, and each attached companion's.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import type { Keys } from './utils/env.ts';

export class ChannelsKeysService extends Context.Service<
  ChannelsKeysService,
  {
    // The keys in `dir` now (read at each call, so a new companion's key works without a restart); a key that cannot be
    // read is empty.
    readonly read: (dir: string) => Effect.Effect<Keys>;
  }
>()('agentlab/channels/ChannelsKeysService', {
  make: Effect.sync(() => {
    const text = (path: string): string => {
      try {
        return readFileSync(path, 'utf8').trim();
      } catch {
        return '';
      }
    };
    return {
      read: (dir: string) =>
        Effect.sync(() => {
          const companions = new Map<string, string>();
          let names: string[] = [];
          try {
            names = readdirSync(join(dir, 'companions'));
          } catch {
            names = [];
          }
          for (const f of names)
            if (f.endsWith('.key')) companions.set(f.slice(0, -4), text(join(dir, 'companions', f)));
          return { control: text(join(dir, 'control.key')), companions };
        }),
    };
  }),
}) {
  static readonly layer: Layer.Layer<ChannelsKeysService> = Layer.effect(this, this.make);
}
