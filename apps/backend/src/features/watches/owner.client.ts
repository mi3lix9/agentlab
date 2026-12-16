// The Accounts app's owner routes for the `watch` command, on loopback with the agent's Accounts key (the same routes the
// hub uses).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { client } from '@agentlab/core';
import { watchOwner } from '@agentlab/core/watch';
import { Context, Effect, Layer } from 'effect';
import type { WatchCalls } from './utils/command.ts';

export class WatchesOwnerClient extends Context.Service<
  WatchesOwnerClient,
  {
    // the calls, with the key in `home`'s config (the user's home by default)
    readonly calls: (home?: string) => Effect.Effect<WatchCalls>;
  }
>()('agentlab/watches/WatchesOwnerClient', {
  make: Effect.sync(() => ({
    calls: (home = process.env['HOME'] ?? homedir()) =>
      Effect.sync(() => {
        let key = '';
        try {
          key = readFileSync(join(home, '.config', 'agent', 'accounts-key'), 'utf8').trim();
        } catch {
          // no key: the Accounts app refuses the call
        }
        return client(watchOwner, {
          base: `http://127.0.0.1:${PORT}`,
          timeoutMs: 30_000,
          headers: { [KEY_HEADER]: key },
        });
      }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
