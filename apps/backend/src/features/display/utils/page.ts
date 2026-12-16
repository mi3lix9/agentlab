// The Display page: every item with its mode, in groups.
import { items, modeOf } from './items.ts';
import type { Json } from './routes.ts';
import type { Ctx } from './scope.ts';

export function displaySettings(ctx: Ctx): Json {
  const groups = new Map<string, Json[]>();
  for (const i of items(ctx.cluster)) {
    groups.set(i.group, [
      ...(groups.get(i.group) ?? []),
      { key: i.key, label: i.label, mode: modeOf(ctx.cluster, i.key, ctx.display) },
    ]);
  }
  return { presenting: ctx.display.presenting, groups: [...groups].map(([name, list]) => ({ name, items: list })) };
}
