// The scheme the browser reached the edge on, from the edge's X-Forwarded-Proto: Traefik says `wss`/`ws` for a
// WebSocket upgrade, which is https/http underneath; '' when it names neither.
export function forwardedScheme(value: string | string[] | undefined): 'https' | 'http' | '' {
  const first = (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim().toLowerCase() ?? '';
  if (first === 'https' || first === 'wss') return 'https';
  if (first === 'http' || first === 'ws') return 'http';
  return '';
}

// Whether the request is a WebSocket upgrade, by the scheme the edge forwarded (forwardAuth drops `Upgrade`).
export function forwardedUpgrade(value: string | string[] | undefined): boolean {
  const first = (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim().toLowerCase() ?? '';
  return first === 'ws' || first === 'wss';
}
