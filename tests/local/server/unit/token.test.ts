import { describe, expect, test } from 'bun:test';
import { tokenMatches } from '#local/src/features/server/utils/token.ts';

const TOKEN = 'a'.repeat(64);

describe('the token check', () => {
  test('takes the token as a bearer token, in any case of the word', () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`bearer ${TOKEN}`, TOKEN)).toBe(true);
  });

  test('refuses a missing, wrong, partial or unprefixed token', () => {
    expect(tokenMatches(null, TOKEN)).toBe(false);
    expect(tokenMatches('', TOKEN)).toBe(false);
    expect(tokenMatches('Bearer ', TOKEN)).toBe(false);
    expect(tokenMatches(`Bearer ${'b'.repeat(64)}`, TOKEN)).toBe(false);
    expect(tokenMatches(`Bearer ${TOKEN.slice(1)}`, TOKEN)).toBe(false);
    expect(tokenMatches(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false);
    expect(tokenMatches(`Basic ${TOKEN}`, TOKEN)).toBe(false);
    expect(tokenMatches(`Bearer ${TOKEN} ${TOKEN}`, TOKEN)).toBe(false);
  });

  test('never matches when no token is set', () => {
    expect(tokenMatches('Bearer ', '')).toBe(false);
    expect(tokenMatches('Bearer x', '')).toBe(false);
  });
});
