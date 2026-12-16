// The gate's half of "Open T3" (the hub's t3open.ts): on the cluster domain the gate serves pages on T3's own host, so
// /_agentlab/t3/<id> can ask the agent's Accounts app to sign this browser in to T3: it checks the owner's T3 session
// cookie and, when T3 doesn't know the browser, pairs it with a one-time credential, and hands back T3's Set-Cookie.
import { invoke } from '@agentlab/core';
import { accounts } from '@agentlab/core/accounts';
import { Cause, Context, Effect, Layer } from 'effect';
import { set } from 'evlog/effect';
import { accountsAt } from '@/core/accounts-client.ts';

const TIMEOUT_MS = 30_000; // Accounts may pair a credential and redeem it

export interface Browser {
  cookie: string; // its Cookie header
  userAgent: string;
  ip: string;
}

// T3's Set-Cookie for the browser, asked of the agent's Accounts app at `upstream`.
export type BrowserSession = (agentId: string, upstream: string, browser: Browser) => Promise<string[]>;

export interface Pairing {
  // T3's Set-Cookie for a browser paired now, [] when it is signed in already or Accounts can't be asked (T3 then
  // shows its own pairing page)
  readonly signIn: (agentId: string, upstream: string, browser: Browser) => Effect.Effect<string[]>;
}

export class PairingClient extends Context.Service<PairingClient, Pairing>()('agentlab/pairing/PairingClient') {
  // the ask over the agents' Accounts keys (the folder `keys`)
  static ask(keys: string): BrowserSession {
    return async (agentId, upstream, browser) =>
      (
        await invoke(accounts.browserSession, browser, {
          ...accountsAt(keys, agentId, upstream),
          timeoutMs: TIMEOUT_MS,
        })
      ).cookies;
  }

  static make(ask: BrowserSession): Pairing {
    return {
      signIn: (agentId, upstream, browser) =>
        Effect.tryPromise(() => ask(agentId, upstream, browser)).pipe(
          Effect.catchCause((cause) => {
            const error = Cause.squash(cause);
            const why = error instanceof Error ? error.message : '';
            return set({ pairing: { agent: agentId, opened: 'without signing in', why } }).pipe(
              Effect.as([] as string[]),
            );
          }),
        ),
    };
  }

  static layer(ask: BrowserSession): Layer.Layer<PairingClient> {
    return Layer.succeed(PairingClient, PairingClient.make(ask));
  }
}
