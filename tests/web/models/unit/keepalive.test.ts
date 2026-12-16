import { describe, expect, it } from 'vitest';
import type { KeepaliveProvider } from '@agentlab/core/keepalive';
import { lastPing, nextPing, providerOf } from '@/features/models/utils/keepalive';

const NOW = 1_800_000_000_000;
const provider = (over: Partial<KeepaliveProvider> = {}): KeepaliveProvider => ({
  instance: 'codex',
  driver: 'codex',
  model: 'm-1',
  last: null,
  next: null,
  signedIn: true,
  tries: 0,
  ...over,
});

describe('a provider’s pings', () => {
  it('names the providers it knows, and any other by its driver', () => {
    expect(providerOf('claudeAgent')).toEqual({ name: 'Claude', brand: 'claude' });
    expect(providerOf('antigravity')).toEqual({ name: 'Antigravity', brand: '' });
  });

  it('says when it never pinged, last pinged, or failed', () => {
    expect(lastPing(provider(), NOW)).toBe('Not pinged yet');
    expect(lastPing(provider({ last: { at: NOW - 12 * 60_000, ok: true, reason: null } }), NOW)).toBe(
      'Last ping 12 min ago',
    );
    expect(lastPing(provider({ last: { at: NOW - 3_600_000, ok: false, reason: 'no answer\nmore' } }), NOW)).toBe(
      'Last ping failed 1 h ago: no answer',
    );
  });

  it('says when the next ping runs, now when it is due, nothing when none is scheduled', () => {
    expect(nextPing(provider(), NOW)).toBe('');
    expect(nextPing(provider({ next: NOW - 5000 }), NOW)).toBe('Next ping now');
    expect(nextPing(provider({ next: NOW + 4.8 * 3_600_000 }), NOW)).toBe('Next ping in 4 h 48 min');
  });
});
