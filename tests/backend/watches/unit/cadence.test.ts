import { describe, expect, test } from 'bun:test';
import { HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';
import { checkEveryMs, LATE_EVERY_MS } from '#backend/src/features/watches/utils/cadence.ts';

describe('when a watch’s checks run', () => {
  test('every 15 minutes for the first 2 hours after release, hourly to a day, then every 6 hours', () => {
    const at = (hours: number) => checkEveryMs(1_000_000, 1_000_000 + hours * HOUR_MS);
    expect([at(0), at(1.99), at(2), at(23.99), at(24), at(30)]).toEqual([
      15 * MINUTE_MS,
      15 * MINUTE_MS,
      HOUR_MS,
      HOUR_MS,
      LATE_EVERY_MS,
      6 * HOUR_MS,
    ]);
  });
});
