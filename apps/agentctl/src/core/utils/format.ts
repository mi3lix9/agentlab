// How agentlab writes numbers and times in what it prints and stores.

// Now, to the second, for a 'written at' field: in UTC, or the host's local time with its offset.
export function stamp(utc = false, at: Date = new Date()): string {
  if (utc) return at.toISOString().replace(/\.\d{3}Z$/, '+00:00');
  const off = -at.getTimezoneOffset();
  const pad = (n: number): string => String(Math.abs(n)).padStart(2, '0');
  const local = new Date(at.getTime() + off * 60_000).toISOString().slice(0, 19);
  return `${local}${off >= 0 ? '+' : '-'}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`;
}

// f'{n:g}' for the numbers agentlab prints (hours, CPUs).
export function g(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Number(n.toPrecision(6)));
}

// A number with `digits` decimals, as Python's f'{n:.1f}' prints it.
export function fixed(n: number, digits: number): string {
  return n.toFixed(digits);
}
