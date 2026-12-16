// Picking rows in a list: a box on each, shift-click for a range.

/** `selected` with `id` put in, or taken out when it was there. */
export const toggleIn = (selected: string[], id: string) =>
  selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id];

/** Shift-select: every row from `anchor` to `id` in the shown order added to `selected` (just `id` with no anchor). */
export function selectRange(order: string[], selected: string[], anchor: string | null, id: string): string[] {
  const a = anchor === null ? -1 : order.indexOf(anchor);
  const b = order.indexOf(id);
  if (a === -1 || b === -1) return selected.includes(id) ? selected : [...selected, id];
  const span = order.slice(Math.min(a, b), Math.max(a, b) + 1);
  return [...selected, ...span.filter((x) => !selected.includes(x))];
}
