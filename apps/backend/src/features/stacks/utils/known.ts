// Which containers the hub may act on.
import type { Host } from '@/core/host-context.ts';
import { containersOf } from './containers.ts';

// A container of one of our stacks (or an extra stack the hub was given); Coolify's own only for its logs.
export function knownContainer(host: Host, name: string, forLogs: boolean): boolean {
  const row = containersOf(host.store)?.items.find((c) => c.name === name);
  return row !== undefined && Boolean(row.stack) && (forLogs || row.stack !== 'coolify');
}
