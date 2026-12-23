// One connector's sign-in, a machine: not_connected (no such connector, or never signed in) -> ok -> refreshing (its token
// is half spent: a call through mcp-remote renews it under mcp-remote's own lease) -> ok; expired (past expiry and not
// renewed yet: tried again) and needs_signin (the server refused the refresh, or the sign-in file is gone: the owner
// signs in again on the Connectors page). A passing failure (the network, the server down) changes no state until it
// has happened FAILURES_TO_GIVE_UP times in a row. Pure; its row in runs.db keeps the snapshot.
import type { SigninState } from '@agentlab/core/watch';
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';

export { SIGNIN_STATES, type SigninState } from '@agentlab/core/watch';

export const FAILURES_TO_GIVE_UP = 3;

// Loose: a saved context keeps the keys an older version wrote.
export const SigninContext = z.looseObject({
  expiresAt: z.number(), // epoch ms of the access token, 0 when it has none (a header connector)
  why: z.string(),
  failures: z.number().default(0), // passing failures in a row
  from: z.enum(['ok', 'expired']).default('ok'), // the state a renewal started from
});
export type SigninContext = z.infer<typeof SigninContext>;

export type SigninEvent =
  | { type: 'connected'; expiresAt: number }
  | { type: 'disconnected' }
  | { type: 'due' } // half spent, or past expiry: renew now
  | { type: 'refreshed'; expiresAt: number }
  | { type: 'refresh_failed'; why: string; pastExpiry: boolean } // a passing failure (network, the server down)
  | { type: 'auth_failed'; why: string } // the server refused the sign-in: only the owner fixes it
  | { type: 'lapsed' } // past expiry and not renewed
  | { type: 'signed_in'; expiresAt: number }; // a new sign-in is on disk

export const signinMachine = setup({
  types: { context: {} as SigninContext, events: {} as SigninEvent },
  guards: {
    // the token ran out and the renewal keeps failing (or already had when it started)
    lapses: ({ context, event }) =>
      event.type === 'refresh_failed' &&
      event.pastExpiry &&
      (context.from === 'expired' || context.failures + 1 >= FAILURES_TO_GIVE_UP),
  },
  actions: {
    expiry: assign(({ event }) => ('expiresAt' in event ? { expiresAt: event.expiresAt, why: '', failures: 0 } : {})),
    why: assign(({ event }) => ('why' in event ? { why: event.why.slice(0, 500) } : {})),
    failed: assign(({ context, event }) =>
      event.type === 'refresh_failed' ? { why: event.why.slice(0, 500), failures: context.failures + 1 } : {},
    ),
    fromOk: assign({ from: 'ok' }),
    fromExpired: assign({ from: 'expired' }),
  },
}).createMachine({
  id: 'signin',
  initial: 'not_connected',
  context: { expiresAt: 0, why: '', failures: 0, from: 'ok' },
  on: { disconnected: { target: '.not_connected' } },
  states: {
    not_connected: { on: { connected: { target: 'ok', actions: 'expiry' } } },
    ok: {
      on: {
        due: { target: 'refreshing', actions: 'fromOk' },
        lapsed: { target: 'expired' },
        auth_failed: { target: 'needs_signin', actions: 'why' },
        signed_in: { target: 'ok', actions: 'expiry' },
      },
    },
    refreshing: {
      on: {
        refreshed: { target: 'ok', actions: 'expiry' },
        refresh_failed: [
          { guard: 'lapses', target: 'expired', actions: 'failed' },
          { target: 'ok', actions: 'failed' },
        ],
        auth_failed: { target: 'needs_signin', actions: 'why' },
        lapsed: { target: 'expired' }, // a renewal that never came back (a crash mid-way)
      },
    },
    expired: {
      on: {
        due: { target: 'refreshing', actions: 'fromExpired' },
        auth_failed: { target: 'needs_signin', actions: 'why' },
        signed_in: { target: 'ok', actions: 'expiry' },
      },
    },
    needs_signin: { on: { signed_in: { target: 'ok', actions: 'expiry' } } },
  },
});

export type SigninSnapshot = SnapshotFrom<typeof signinMachine>;

export function freshSignin(): SigninSnapshot {
  return initialTransition(signinMachine)[0];
}

export function restoreSignin(state: SigninState, context: SigninContext): SigninSnapshot {
  return signinMachine.resolveState({ value: state, context });
}

export function signinState(snapshot: SigninSnapshot): SigninState {
  return snapshot.value;
}

// The next snapshot; an event its state does not take is a bug, so it throws.
export function moveSignin(snapshot: SigninSnapshot, event: SigninEvent): SigninSnapshot {
  if (!snapshot.can(event)) throw new Error(`a sign-in ${signinState(snapshot)} cannot take ${event.type}`);
  return transition(signinMachine, snapshot, event)[0];
}

// Whether a check can read the connector.
export function signinUsable(state: SigninState): boolean {
  return state === 'ok' || state === 'refreshing';
}
