import { describe, expect, test } from 'bun:test';
import {
  FAILURES_TO_GIVE_UP,
  freshSignin,
  moveSignin,
  restoreSignin,
  SIGNIN_STATES,
  signinMachine,
  SigninContext,
  signinState,
  type SigninEvent,
  type SigninState,
} from '#backend/src/features/connectors/signin.machine.ts';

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

const at = (state: SigninState) => restoreSignin(state, { expiresAt: 50, why: '', failures: 0, from: 'ok' });
const run = (events: SigninEvent[], from = freshSignin()) => events.reduce(moveSignin, from);
const connected = () => moveSignin(freshSignin(), { type: 'connected', expiresAt: 100 });
const NETWORK: SigninEvent = { type: 'refresh_failed', why: 'offline', pastExpiry: false };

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

  test('ok -> refreshing -> ok: a renewal keeps the new expiry and clears what was counted', () => {
    const failing = run([{ type: 'due' }, NETWORK, { type: 'due' }], connected());
    expect(failing.context.failures).toBe(1);
    const renewed = run([{ type: 'refreshed', expiresAt: 4000 }], failing);
    expect([signinState(renewed), renewed.context.expiresAt, renewed.context.failures, renewed.context.why]).toEqual([
      'ok',
      4000,
      0,
      '',
    ]);
  });

  test('a refused refresh needs the owner, and a new sign-in puts it right', () => {
    const refused = run([{ type: 'due' }, { type: 'auth_failed', why: 'invalid_grant' }], connected());
    expect([signinState(refused), refused.context.why]).toEqual(['needs_signin', 'invalid_grant']);
    const back = moveSignin(refused, { type: 'signed_in', expiresAt: 9000 });
    expect([signinState(back), back.context.expiresAt, back.context.why]).toEqual(['ok', 9000, '']);
  });

  test('a network failure changes no state until it has happened three times in a row', () => {
    expect(FAILURES_TO_GIVE_UP).toBe(3);
    let snap = connected();
    const states: SigninState[] = [];
    for (let i = 0; i < FAILURES_TO_GIVE_UP; i++) {
      snap = run([{ type: 'due' }, { type: 'refresh_failed', why: 'timeout', pastExpiry: true }], snap);
      states.push(signinState(snap));
    }
    // each back to ok until the third, which is past expiry: the token ran out
    expect(states).toEqual(['ok', 'ok', 'expired']);
    expect([snap.context.failures, snap.context.why]).toEqual([3, 'timeout']);
  });

  test('three failures before the token runs out leave it ok, and one success starts the count again', () => {
    let snap = connected();
    for (let i = 0; i < 4; i++) snap = run([{ type: 'due' }, NETWORK], snap);
    expect([signinState(snap), snap.context.failures]).toEqual(['ok', 4]);
    snap = run([{ type: 'due' }, { type: 'refreshed', expiresAt: 500 }], snap);
    expect(snap.context.failures).toBe(0);
    snap = run([{ type: 'due' }, NETWORK], snap);
    expect(snap.context.failures).toBe(1);
  });

  test('a renewal that starts from expired stays expired while it fails, and one that works recovers it', () => {
    const expired = run([{ type: 'lapsed' }], connected());
    const failed = run([{ type: 'due' }, { type: 'refresh_failed', why: 'offline', pastExpiry: true }], expired);
    expect([signinState(failed), failed.context.failures]).toEqual(['expired', 1]);
    const recovered = run([{ type: 'due' }, { type: 'refreshed', expiresAt: 700 }], failed);
    expect(signinState(recovered)).toBe('ok');
  });

  test('a context saved before the failures were counted reads as none, and keeps what else it held', () => {
    const old = SigninContext.parse({ expiresAt: 5, why: 'x', older: 1 });
    expect(old).toMatchObject({ expiresAt: 5, why: 'x', failures: 0, from: 'ok', older: 1 });
  });
});
