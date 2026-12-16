// Every time is an integer in epoch ms (docs/architecture.md §5.1). T3's and the stores' ISO 8601 times (UTC, ending in
// Z) are compared as strings, so `stamp` writes them the same way.

export const SECOND_MS = 1000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

// An ISO 8601 time as epoch ms; 0 when there is none or it doesn't read.
export function fromIso(text: string): number {
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : 0;
}

// Epoch ms (default now) as ISO 8601 in UTC, e.g. 2026-11-04T11:48:15.816Z.
export function stamp(atMs?: number): string {
  return new Date(atMs ?? Date.now()).toISOString();
}

// Such a time (T3's, a store's) in epoch ms; 0 when there is none, a RangeError when it isn't a time.
export function epochMs(iso: unknown): number {
  if (typeof iso !== 'string' || !iso) return 0;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new RangeError(`not a T3 time: ${iso}`);
  return ms;
}
