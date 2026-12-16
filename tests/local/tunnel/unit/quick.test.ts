import { describe, expect, test } from 'bun:test';
import { quickLine } from '#local/src/features/tunnel/utils/quick.ts';

describe('a quick tunnel’s output', () => {
  test('is ready once it has said its address and registered a connection, in either order', () => {
    const state = { address: '', registered: false };
    expect(quickLine(state, '2026-12-08T10:00:00Z INF Requesting new quick Tunnel on trycloudflare.com...')).toEqual(
      {},
    );
    expect(
      quickLine(state, '|  https://quiet-river-demo-test.trycloudflare.com                                       |'),
    ).toEqual({});
    expect(quickLine(state, '2026-12-08T10:00:03Z INF Registered tunnel connection connIndex=0')).toEqual({
      ready: 'https://quiet-river-demo-test.trycloudflare.com',
    });
    const early = { address: '', registered: false };
    quickLine(early, 'INF Registered tunnel connection connIndex=0');
    expect(quickLine(early, 'https://a-b.trycloudflare.com').ready).toBe('https://a-b.trycloudflare.com');
  });

  test('takes only a trycloudflare.com address, the first one it says', () => {
    const state = { address: '', registered: true };
    expect(quickLine(state, 'see https://developers.cloudflare.com/cloudflare-one/ for more')).toEqual({});
    expect(quickLine(state, 'https://evil.trycloudflare.com.example.org').ready).toBeUndefined();
    expect(quickLine(state, 'https://one.trycloudflare.com').ready).toBe('https://one.trycloudflare.com');
    expect(quickLine(state, 'https://two.trycloudflare.com').ready).toBe('https://one.trycloudflare.com');
  });

  test('says what went wrong in the person’s words', () => {
    const state = { address: '', registered: false };
    expect(quickLine(state, 'ERR Error unmarshaling QuickTunnel response: 429 Too Many Requests').error).toContain(
      'tries again',
    );
    expect(quickLine(state, '2026-12-08T10:00:00Z ERR connection refused to origin').error).toBe(
      'connection refused to origin',
    );
  });
});
