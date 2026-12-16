// T3 pairing links and the devices paired to this agent's T3, and a browser's T3 sign-in done beside it.
import type * as auth from '@agentlab/t3/auth';
import { set, withLogger } from 'evlog/effect';
import { Context, Effect, Layer } from 'effect';
import type { z } from 'zod';
import type { Device, accounts } from '@agentlab/core/accounts';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { browserSession, devices, pair, revoke, type Kind } from './utils/pairing.ts';

export class PairingService extends Context.Service<
  PairingService,
  {
    readonly devices: Effect.Effect<z.infer<typeof Device>[]>;
    // '' or why not
    readonly revoke: (sessionId: string) => Effect.Effect<string>;
    readonly pair: (kind: Kind, label: string, host?: string) => Effect.Effect<z.infer<typeof accounts.pair.output>>;
    // [] when T3 has the browser signed in already or can't be asked
    readonly browserSession: (browser: auth.Browser, io?: auth.Io) => Effect.Effect<string[]>;
  }
>()('agentlab/pairing/PairingService', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    return {
      devices: devices(ctx),
      revoke: (sessionId) =>
        Effect.gen(function* revokeDevice() {
          const why = yield* revoke(ctx, sessionId);
          yield* set({ pairing: { revoked: why === '' } });
          return why;
        }).pipe(withLogger('pairing.revoke')),
      pair: (kind, label, host) =>
        Effect.gen(function* pairDevice() {
          const made = yield* pair(ctx, kind, label, host);
          yield* set({ pairing: { kind, available: made.available } });
          return made;
        }).pipe(withLogger('pairing.pair')),
      browserSession: (browser, io) => browserSession(ctx, browser, run, io),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
