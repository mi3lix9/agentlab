// When a watch's checks run (owner decision 15): every 15 minutes for the first 2 hours after release, while a new
// problem shows fastest; then hourly to 24 hours; past that (a window extended beyond a day) every 6 hours.
import { DAY_MS, HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';

export const CADENCE = [
  { untilMs: 2 * HOUR_MS, everyMs: 15 * MINUTE_MS },
  { untilMs: DAY_MS, everyMs: HOUR_MS },
] as const;
export const LATE_EVERY_MS = 6 * HOUR_MS;

export function checkEveryMs(releasedAt: number, now: number): number {
  const since = now - releasedAt;
  return CADENCE.find((c) => since < c.untilMs)?.everyMs ?? LATE_EVERY_MS;
}
