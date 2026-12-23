// What the agent hands over, as items to check: the one place an outbox folder is read. Checking and acting on an item is
// utils/outbox.ts, recording it the ledger's (the tasks feature).
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import { serve } from '@/core/companion-runtime.ts';
import { OutboxFolderService, type Swept } from './folder.service.ts';

export class OutboxService extends Context.Service<
  OutboxService,
  {
    readonly box: (outbox: string) => string;
    // deletes the folders not in `running` that nothing changed in since `beforeMs` (see OutboxFolders.sweep)
    readonly sweep: (running: ReadonlySet<string>, beforeMs: number) => Effect.Effect<Swept>;
    // the items of the folder's send.json (one item or a list), taken once
    readonly items: (box: string) => Effect.Effect<unknown[]>;
    // the items not taken yet go back for the next pass
    readonly putBack: (box: string, items: readonly unknown[]) => Effect.Effect<void>;
    // a PR review's hand-over (review.json), taken once; null when there is none
    readonly review: (box: string) => Effect.Effect<unknown>;
    // its code findings, handed over ahead of it while QA still runs (code.json), taken once; null when there are none
    readonly code: (box: string) => Effect.Effect<unknown>;
  }
>()('agentlab/outbox/OutboxService', {
  make: Effect.gen(function* make() {
    const folders = yield* OutboxFolderService;
    return {
      box: folders.box,
      sweep: folders.sweep,
      items: (box) =>
        Effect.map(folders.take(box, 'send.json'), (taken) =>
          taken === null ? [] : Array.isArray(taken) ? taken.map((one: unknown) => one) : [taken],
        ),
      putBack: folders.putBack,
      review: (box) => folders.take(box, 'review.json'),
      code: (box) => folders.take(box, 'code.json'),
    };
  }),
}) {
  // over the outbox folders under `root`
  static layer(root: string): Layer.Layer<OutboxService> {
    return Layer.effect(this, this.make).pipe(Layer.provide(OutboxFolderService.layer(root)));
  }
}

serve((opts) => OutboxService.layer(join(opts.files, 'outbox')));
