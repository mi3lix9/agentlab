// What the stack checks work out from what a companion or a stack reported.

// What a companion that stopped as "not configured" misses ("owner.txt, bot-token.txt"), from its status.json;
// '' when it is not in that state.
export function missingSecrets(status: Record<string, unknown> | null): string {
  const s = status ?? {};
  if (s['state'] !== 'not configured') return '';
  const error = typeof s['error'] === 'string' ? s['error'] : '';
  const at = error.indexOf('missing ');
  const rest = at < 0 ? '' : error.slice(at + 'missing '.length);
  return rest.split(' (')[0] || 'its secrets';
}

// Whether `t3 status --json` says T3 Connect is on; null when it printed no such answer.
export function t3ConnectOn(out: string): boolean | null {
  try {
    const status: unknown = JSON.parse(out.slice(out.indexOf('{')));
    const connect = (status as { connect?: { enabled?: unknown } | null } | null)?.connect;
    return typeof connect?.enabled === 'boolean' ? connect.enabled : connect === null ? false : null;
  } catch {
    return null;
  }
}
