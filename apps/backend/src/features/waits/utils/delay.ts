// When a chat a usage limit stopped is continued, and how soon a job that can't tell yet asks again: the one policy.
import type { Stopped } from './stopped.ts';

export const SCAN_MS = 60_000; // the scan of stopped chats, and the delay of a "continue" asked again
export const AFTER_RESET_MS = 60_000; // a minute's leeway: the pool's minutes are rounded
export const UNKNOWN_MS = 3_600_000; // nothing says when it resets: an hour after the stop

// A minute after the limit resets, or an hour and a minute after the stop when nothing says when (ms).
export function dueMsOf(s: Stopped): number {
  return (s.resets_at ?? s.stopped + UNKNOWN_MS) + AFTER_RESET_MS;
}
