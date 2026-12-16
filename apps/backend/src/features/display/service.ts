// What the page shows: each item is 'show', 'present' (hidden while presenting) or 'hide'; hidden things are never sent.
import type { ClusterJson } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import { UnknownSetting } from './errors.ts';
import { DisplayRepository } from './repository.ts';
import { items, MODES, type Display, type Mode } from './utils/items.ts';

const isMode = (value: unknown): value is Mode => MODES.some((m) => m === value);

export class DisplayService extends Context.Service<
  DisplayService,
  {
    readonly load: Effect.Effect<Display>;
    readonly setMode: (c: ClusterJson, key: string, value: unknown) => Effect.Effect<void, UnknownSetting>;
    readonly setPresenting: (on: boolean) => Effect.Effect<void>;
  }
>()('agentlab/display/DisplayService', {
  make: Effect.gen(function* make() {
    const repo = yield* DisplayRepository;
    return {
      load: Effect.all({ presenting: repo.presenting, items: repo.modes }),
      setMode: (c, key, value) =>
        Effect.gen(function* setMode() {
          if (!isMode(value) || !items(c).some((i) => i.key === key)) {
            return yield* new UnknownSetting({ message: 'Unknown setting.' });
          }
          yield* repo.setMode(key, value);
        }),
      setPresenting: repo.setPresenting,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DisplayRepository.layer));
}
