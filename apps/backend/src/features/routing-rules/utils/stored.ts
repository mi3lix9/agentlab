// A JSON column's value as stored: its JSON read, else the text as it is; a number as it is; null when there is none.
export function storedValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}
