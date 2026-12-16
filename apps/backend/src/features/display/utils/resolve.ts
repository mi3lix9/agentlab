// Which route a request may use: its display keys must be on the page and in the viewer's scope.
import { agentIds, companions } from '@agentlab/platform/cluster';
import { HubForbidden, HubNotFound } from '@/features/display/errors.ts';
import { visible } from './items.ts';
import type { Handler, Method, Route } from './routes.ts';
import { inScope, type Ctx } from './scope.ts';

function known(ctx: Ctx, key: string, groups: string[]): boolean {
  const first = groups[0] ?? '';
  if (key === 'agent:{0}' || key === 'own.{0}') return agentIds(ctx.cluster).includes(first);
  if (key === 'companion:{0}' || key === 'owncompanion.{0}') return companions(ctx.cluster).has(first);
  return true;
}

// (handler, groups) for a route this person may use; NotFound or Forbidden otherwise.
export function resolveRoute(table: readonly Route[], ctx: Ctx, method: Method, path: string): [Handler, string[]] {
  for (const r of table) {
    if (r.method !== method) continue;
    const m = r.pattern.exec(path);
    if (!m) continue;
    const groups = m.slice(1).map((g: string | undefined) => g ?? '');
    for (const key of r.keys) {
      const k = key.replace(/\{(\d)\}/g, (_, i: string) => groups[Number(i)] ?? '');
      if (!known(ctx, key, groups) || !visible(ctx.cluster, k, ctx.display))
        throw new HubNotFound({ message: 'not found' });
      if (!inScope(ctx, k)) throw new HubForbidden({ message: 'not yours' });
    }
    return [r.handler, groups];
  }
  throw new HubNotFound({ message: 'not found' });
}
