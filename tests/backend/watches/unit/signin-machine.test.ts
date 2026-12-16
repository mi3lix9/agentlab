import { describe, expect, test } from 'bun:test';
import {
  freshSignin,
  moveSignin,
  restoreSignin,
  SIGNIN_STATES,
  signinMachine,
  signinState,
  type SigninEvent,
  type SigninState,
} from '#backend/src/features/watches/signin.machine.ts';

const EVENTS: SigninEvent[] = [
  { type: 'connected', expiresAt: 100 },
  { type: 'disconnected' },
  { type: 'due' },
  { type: 'refreshed', expiresAt: 200 },
  { type: 'refresh_failed', why: 'offline', pastExpiry: false },
  { type: 'auth_failed', why: 'invalid_grant' },
  { type: 'lapsed' },
  { type: 'signed_in', expiresAt: 300 },
];

const MATRIX: [SigninState, Partial<Record<SigninEvent['type'], SigninState>>][] = [
  ['not_connected', { connected: 'ok', disconnected: 'not_connected' }],
  [
    'ok',
    {
      due: 'refreshing',
      lapsed: 'expired',
      auth_failed: 'needs_signin',
      signed_in: 'ok',
      disconnected: 'not_connected',
    },
  ],
  [
    'refreshing',
    {
      refreshed: 'ok',
      refresh_failed: 'ok',
      auth_failed: 'needs_signin',
      lapsed: 'expired',
      disconnected: 'not_connected',
    },
  ],
  ['expired', { due: 'refreshing', auth_failed: 'needs_signin', signed_in: 'ok', disconnected: 'not_connected' }],
  ['needs_signin', { signed_in: 'ok', disconnected: 'not_connected' }],
];

const at = (state: SigninState) => restoreSignin(state, { expiresAt: 50, why: '' });
const run = (events: SigninEvent[], from = freshSignin()) => events.reduce(moveSignin, from);

describe('the connector sign-in machine', () => {
  test('it knows every state it keeps, and the matrix tries each', () => {
    expect(new Set(Object.keys(signinMachine.config.states ?? {}))).toEqual(new Set(SIGNIN_STATES));
    expect(new Set(MATRIX.map(([s]) => s))).toEqual(new Set(SIGNIN_STATES));
  });

  for (const [state, allowed] of MATRIX) {
    test(`${state}: takes only its events, each to its state`, () => {
      for (const event of EVENTS) {
        const target = allowed[event.type];
        if (target) expect([event.type, signinState(moveSignin(at(state), event))]).toEqual([event.type, target]);
        else expect(() => moveSignin(at(state), event)).toThrow(`a sign-in ${state} cannot take ${event.type}`);
      }
    });
  }

  test('refreshed keeps the new expiry; a passing failure past expiry is expired, a refused refresh needs the owner', () => {
    const ok = moveSignin(freshSignin(), { type: 'connected', expiresAt: 100 });
    const renewed = run([{ type: 'due' }, { type: 'refreshed', expiresAt: 4000 }], ok);
    expect([signinState(renewed), renewed.context.expiresAt]).toEqual(['ok', 4000]);
    const late = moveSignin(at('refreshing'), { type: 'refresh_failed', why: 'offline', pastExpiry: true });
    expect([signinState(late), late.context.why]).toEqual(['expired', 'offline']);
    const refused = run([{ type: 'due' }, { type: 'auth_failed', why: 'invalid_grant' }], late);
    expect([signinState(refused), refused.context.why]).toEqual(['needs_signin', 'invalid_grant']);
    expect(signinState(moveSignin(refused, { type: 'signed_in', expiresAt: 9000 }))).toBe('ok');
  });
});
