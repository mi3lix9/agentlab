// The hub's side: the stacks agentctl rendered, read-only (a stack's compose file is changed in cluster.toml, then
// deployed). The host's side, the containers it sees and the network fixes, is applier.service.ts.
import { Context, Effect, Layer } from 'effect';
import { UnknownStack } from './errors.ts';
import { StacksRenderedService } from './rendered.service.ts';
import type { Stack } from './utils/rendered.ts';

interface Stacks {
  readonly list: Effect.Effect<Stack[]>;
  readonly read: (sid: string) => Effect.Effect<string, UnknownStack>; // the stack's compose file
}

export class StacksService extends Context.Service<StacksService, Stacks>()('agentlab/stacks/StacksService') {
  static readonly make = Effect.gen(function* make() {
    const rendered = yield* StacksRenderedService;
    return {
      list: rendered.list,
      read: (sid: string) =>
        Effect.flatMap(rendered.list, (stacks) =>
          stacks.some((s) => s.id === sid)
            ? rendered.compose(sid)
            : Effect.fail(new UnknownStack({ message: 'Unknown stack.' })),
        ),
    };
  });

  static readonly layer: Layer.Layer<StacksService, never, StacksRenderedService> = Layer.effect(this, this.make);
}
