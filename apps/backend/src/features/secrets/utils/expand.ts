// A map entry's text with the companion's name and display name filled in.

export function expand(value: unknown, name: string, display: string): unknown {
  if (typeof value === 'string') return value.replaceAll('{companion}', name).replaceAll('Companion', display);
  if (Array.isArray(value)) return value.map((v) => expand(v, name, display));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expand(v, name, display)]));
  }
  return value;
}
