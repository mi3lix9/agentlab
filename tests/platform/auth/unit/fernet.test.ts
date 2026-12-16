import { describe, expect, test } from 'bun:test';
import { cookieFernet, Fernet } from '#packages/platform/src/auth/fernet.ts';
import { SECOND_MS } from '#packages/platform/src/utils/time.ts';

const IV = Uint8Array.from({ length: 16 }, (_, i) => i);

describe('Fernet', () => {
  test("the spec's vector", () => {
    const f = new Fernet(Buffer.from('cw_0x689RpI-jtRR7oE8h_eQsKImvJapLeSbXpwF4e4=', 'base64url'));
    const token =
      'gAAAAAAdwJ6wAAECAwQFBgcICQoLDA0ODy021cpGVWKZ_eEwCGM4BLLF_5CV9dOPmrhuVUPgJobwOz7JcbmrR64jVmpU4IwqDA==';
    expect(f.encrypt(Buffer.from('hello'), 499162800 * SECOND_MS, IV)).toBe(token);
    expect(f.decrypt(token, 60, (499162800 + 10) * SECOND_MS)?.toString()).toBe('hello');
  });

  test('the same bytes as the Python gate (cryptography.fernet over a derived session.key)', () => {
    // gate/gate/oidc.py SignIn._fernet('agentlab session v1').encrypt(...) at 1800000000 with IV 00..0f
    const python =
      'gAAAAABrSdIAAAECAwQFBgcICQoLDA0OD8jFy4UmROpyCIr93Vx1fS483HG25sMK6TiymIsEyvm60QCIsV6gqXD6_yc24EpVGpXE9kVEWjP4SfcGqoRMyn8=';
    const f = cookieFernet('ab'.repeat(32), 'agentlab session v1');
    expect(f.encrypt(Buffer.from('{"hello":"world"}'), 1_800_000_000 * SECOND_MS, IV)).toBe(python);
    expect(f.decrypt(python, 600, 1_800_000_100 * SECOND_MS)?.toString()).toBe('{"hello":"world"}');
  });

  test('expired, from the future, another key or label, tampered or junk: nothing', () => {
    const f = cookieFernet('ab'.repeat(32), 'agentlab session v1');
    const at = 1_000 * SECOND_MS;
    const token = f.encrypt(Buffer.from('x'), at);
    expect(f.decrypt(token, 600, at + 601 * SECOND_MS)).toBeUndefined();
    expect(f.decrypt(token, 600, at + 600 * SECOND_MS)?.toString()).toBe('x');
    expect(f.decrypt(token, undefined, at + 10 ** 6 * SECOND_MS)?.toString()).toBe('x');
    expect(f.decrypt(token, 600, at - 61 * SECOND_MS)).toBeUndefined();
    expect(cookieFernet('cd'.repeat(32), 'agentlab session v1').decrypt(token, 600, at)).toBeUndefined();
    expect(cookieFernet('ab'.repeat(32), 'agentlab pending v1').decrypt(token, 600, at)).toBeUndefined();
    const flipped = token.slice(0, 30) + (token[30] === 'A' ? 'B' : 'A') + token.slice(31);
    expect(f.decrypt(flipped, 600, at)).toBeUndefined();
    for (const junk of ['', 'x', 'gAAAA', '{"e":"sara@example.com"}', token + '!']) {
      expect(f.decrypt(junk, 600, at)).toBeUndefined();
    }
  });

  test('a key must be 32 bytes', () => {
    expect(() => new Fernet(new Uint8Array(16))).toThrow();
  });
});
