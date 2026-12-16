// What a release folder says about itself (its .layout and the keys of its command bundles); the layout it is built to
// is utils/layout.ts.
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import { Util, type UtilApi } from '@/core/util.ts';
import {
  agentsMountedFrom,
  COMMANDS_KEY,
  commandKeyOf,
  LAYOUT_FILE,
  layoutOf,
  servicesMountedFrom,
} from './utils/layout.ts';

export interface StacksLayout {
  // the layout the release at `dir` was built with; 0 for one from before releases were mounted
  layout(dir: string): Effect.Effect<number>;
  // what the release at `dir` bundled the command `name` from, or null when it records none (an older release)
  commandKey(dir: string, name: string): Effect.Effect<string | null>;
  // whether the services (gate, hub, Docket, channels) may run from the release at `dir`
  mounted(dir: string): Effect.Effect<boolean>;
  // whether the agents' containers may run their commands and Accounts from it
  agentsMounted(dir: string): Effect.Effect<boolean>;
}

export class StacksLayoutService extends Context.Service<StacksLayoutService, StacksLayout>()(
  'agentlab/stacks/StacksLayoutService',
) {
  static make(util: UtilApi): StacksLayout {
    const layout = (dir: string): Effect.Effect<number> => Effect.map(util.readText(join(dir, LAYOUT_FILE)), layoutOf);

    return {
      layout,
      commandKey: (dir, name) =>
        Effect.map(util.loadObject(join(dir, COMMANDS_KEY)), (keys) => commandKeyOf(keys, name)),
      mounted: (dir) => Effect.map(layout(dir), servicesMountedFrom),
      agentsMounted: (dir) => Effect.map(layout(dir), agentsMountedFrom),
    };
  }

  static layer: Layer.Layer<StacksLayoutService, never, Util> = Layer.effect(
    StacksLayoutService,
    Effect.gen(function* made() {
      return StacksLayoutService.of(StacksLayoutService.make(yield* Util));
    }),
  );
}
