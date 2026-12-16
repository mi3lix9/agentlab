import { describe, expect, test } from 'bun:test';
import { step } from '#backend/src/features/sessions/machine.ts';

describe('the sign-in flow', () => {
  test('signed out: a page goes off to sign in, a script is refused', () => {
    expect(step('signedOut', { type: 'visit', page: true })).toEqual({ state: 'authorizing', action: 'authorize' });
    expect(step('signedOut', { type: 'visit', page: false })).toEqual({ state: 'signedOut', action: 'refuse' });
  });

  test('authorizing: a new page load starts over, the callback signs in or fails', () => {
    expect(step('authorizing', { type: 'visit', page: true })).toEqual({ state: 'authorizing', action: 'authorize' });
    expect(step('authorizing', { type: 'visit', page: false })).toEqual({ state: 'authorizing', action: 'refuse' });
    expect(step('authorizing', { type: 'callback.ok' })).toEqual({ state: 'signedIn', action: 'welcome' });
    expect(step('authorizing', { type: 'callback.failed' })).toEqual({ state: 'failed', action: 'reject' });
  });

  test('signed in: let through; logout from anywhere', () => {
    expect(step('signedIn', { type: 'visit', page: false })).toEqual({ state: 'signedIn', action: 'admit' });
    expect(step('signedIn', { type: 'logout' })).toEqual({ state: 'signedOut', action: 'signOut' });
    expect(step('signedOut', { type: 'logout' })).toEqual({ state: 'signedOut', action: 'signOut' });
  });

  test('a callback without a sign-in under way fails', () => {
    expect(step('signedOut', { type: 'callback.failed' })).toEqual({ state: 'failed', action: 'reject' });
    expect(step('signedIn', { type: 'callback.failed' })).toEqual({ state: 'failed', action: 'reject' });
  });
});
