// The wait before try n (1-based): baseMs, doubling each try, at most capMs.
export function backoffMs(n: number, { baseMs, capMs }: { baseMs: number; capMs: number }): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(n - 1, 0));
}
