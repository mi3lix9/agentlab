// When each provider's usage window is pinged. A provider's facts are data here, never a branch in the code that
// schedules or pings: a new provider with a rolling window is one more row, and one not listed gets the defaults.
import type { PoolAccount } from '@agentlab/core/accounts';
import { HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { briefs } from '@/features/briefs/index.ts';

export interface Rolling {
  flow: string | undefined; // its sign-in (the sign-ins feature's flow); undefined: T3 listing its models is the sign-in
  label: string; // its window in the account pool's usage data
  windowMs: number; // how long a window runs when its reset isn't known
}

const FIVE_HOURS_MS = 5 * HOUR_MS;

export const DEFAULT_ROLLING: Rolling = { flow: undefined, label: '5 hours', windowMs: FIVE_HOURS_MS };

// by T3's driver name
export const ROLLING: Record<string, Rolling> = {
  claudeAgent: { flow: 'claude', label: '5 hours', windowMs: FIVE_HOURS_MS },
  codex: { flow: 'codex', label: '5 hours', windowMs: FIVE_HOURS_MS },
};

export const rollingOf = (driver: string): Rolling => ROLLING[driver] ?? DEFAULT_ROLLING;

export const AFTER_RESET_MS = 90 * SECOND_MS; // a ping lands this long after a window resets, so the new window is the one it starts
export const BACKOFF_MS = 5 * MINUTE_MS; // the first retry of a failed ping; each next one waits twice as long
export const BACKOFF_MAX_MS = HOUR_MS;
export const SIGNED_OUT_LOOK_MS = 30 * MINUTE_MS; // a provider that isn't signed in is looked at again this often

// The one short prompt: the smallest answer the provider can give.
export const PING_PROMPT = briefs.PING;

// A ping scheduled further ahead than the longest window plus this can never be right (a reset read in the wrong unit).
export const AHEAD_MARGIN_MS = HOUR_MS;
export const farAheadMs = (): number =>
  Math.max(DEFAULT_ROLLING.windowMs, ...Object.values(ROLLING).map((r) => r.windowMs)) + AHEAD_MARGIN_MS;

// When a provider's current window resets (epoch ms): the first reset still ahead among its usable accounts' windows of
// the label, the account requests go to first.
export function resetOf(accounts: PoolAccount[], flow: string | undefined, label: string, now: number): number | null {
  const resets = accounts
    .filter((acc) => acc.provider === flow && !acc.disabled && !acc.problem)
    .toSorted((x, y) => Number(y.current) - Number(x.current))
    .flatMap((acc) => acc.windows.filter((w) => w.label === label).map((w) => w.resetsAt));
  return resets.find((at) => at !== null && at > now) ?? null;
}

// When the next ping runs (epoch ms): just after the window's reset when that is known and still ahead, else a window's
// length from now.
export function nextPing(now: number, resetAt: number | null, windowMs: number): number {
  return resetAt !== null && resetAt > now ? resetAt + AFTER_RESET_MS : now + windowMs;
}

// How long (ms) after the `tries`-th failure in a row the ping tries again.
export const backoffMs = (tries: number): number => Math.min(BACKOFF_MS * 2 ** Math.max(tries - 1, 0), BACKOFF_MAX_MS);
