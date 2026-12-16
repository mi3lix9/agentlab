// Why a set of channels can't be applied, or ''.
import { collision, type Channel } from '@agentlab/core/channels';

export function invalid(list: readonly Channel[]): string {
  const ids = new Set<string>();
  for (const c of list) {
    if (ids.has(c.id)) return `channel ${c.id} is listed twice`;
    ids.add(c.id);
    const why = collision(c.app, c.attach);
    if (why) return `${c.id}: ${why}`;
  }
  return '';
}
