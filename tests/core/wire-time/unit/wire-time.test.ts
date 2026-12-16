import { describe, expect, test } from 'bun:test';
import {
  nudgeFromWire,
  pageFromWire,
  summaryFromWire,
  type Nudge,
  type Page,
  type Summary,
} from '#packages/core/src/accounts.ts';
import {
  fromWireSeconds,
  fromWireSecondsOrNull,
  wireSeconds,
  wireSecondsOrNull,
} from '#packages/core/src/wire-time.ts';

describe('the Accounts wires keep seconds', () => {
  test('a time goes out in seconds and comes back in whole ms', () => {
    expect(wireSeconds(1_800_000_000_500)).toBe(1_800_000_000.5);
    expect(fromWireSeconds(1_800_000_000.5)).toBe(1_800_000_000_500);
    expect(fromWireSeconds(wireSeconds(1_800_000_000_123))).toBe(1_800_000_000_123);
    expect(fromWireSeconds(0.0004)).toBe(0);
  });

  test('a time that may be missing stays missing', () => {
    expect(wireSecondsOrNull(null)).toBeNull();
    expect(wireSecondsOrNull(2_000)).toBe(2);
    expect(fromWireSecondsOrNull(null)).toBeNull();
    expect(fromWireSecondsOrNull(2)).toBe(2_000);
  });

  test('a nudge read from the wire has its times in ms', () => {
    const nudge: Nudge = {
      run: 'r1',
      thread: 't1',
      title: 'Fix it',
      stopped: 1_800_000_000,
      resets_at: null,
      due: 1_800_000_060.5,
      state: 'scheduled',
      at: 1_800_000_010,
      tries: 0,
      note: '',
      by: 'schedule',
    };
    expect(nudgeFromWire(nudge)).toEqual({
      ...nudge,
      stopped: 1_800_000_000_000,
      resets_at: null,
      due: 1_800_000_060_500,
      at: 1_800_000_010_000,
    });
    expect(nudgeFromWire({ ...nudge, resets_at: 1_800_003_600 }).resets_at).toBe(1_800_003_600_000);
  });

  test('a summary read from the wire has its held tools and T3 update in ms', () => {
    const summary = {
      t3Update: { since: 1_800_000_000 },
      toolsHeld: [{ name: 'gh', at: 1_800_000_100 }],
    } as unknown as Summary;
    const read = summaryFromWire(summary);
    expect(read.t3Update).toMatchObject({ since: 1_800_000_000_000 });
    expect(read.toolsHeld).toMatchObject([{ name: 'gh', at: 1_800_000_100_000 }]);
    expect(summaryFromWire({ ...summary, t3Update: null }).t3Update).toBeNull();
  });

  test('a page read from the wire has its pool resets and code index update in ms', () => {
    const page = {
      pool: {
        accounts: [
          {
            name: 'a',
            windows: [
              { label: '5 hours', used: 1, resetsAt: 1_800_000_000 },
              { label: 'week', used: 2, resetsAt: null },
            ],
          },
        ],
      },
      codeIndex: { updated: 1_800_000_500 },
    } as unknown as Page;
    const read = pageFromWire(page);
    expect(read.pool.accounts[0]?.windows).toEqual([
      { label: '5 hours', used: 1, resetsAt: 1_800_000_000_000 },
      { label: 'week', used: 2, resetsAt: null },
    ]);
    expect(read.codeIndex.updated).toBe(1_800_000_500_000);
    const none = pageFromWire({ pool: { accounts: [] }, codeIndex: {} } as unknown as Page);
    expect('updated' in none.codeIndex).toBe(false);
  });
});
