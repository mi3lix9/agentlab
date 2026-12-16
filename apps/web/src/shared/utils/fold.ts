/** One stretch of activity folded between its first and last item. */
export interface Fold<T> {
  fold: true;
  key: string;
  hidden: T[];
}

/** The first and the last of every run of activity stay, what lies between them folds (two items or more). The run at the
 * very end is the newest, so it keeps its last `newest` items instead of one. A fold's key is its first hidden item's. */
export function foldRuns<T extends { key: string }>(
  items: readonly T[],
  isActivity: (item: T) => boolean,
  open: ReadonlySet<string>,
  newest = 3,
): (T | Fold<T>)[] {
  // the runs of activity and the single items between them, in order
  const groups: { run: boolean; items: T[] }[] = [];
  for (const item of items) {
    const run = isActivity(item);
    const last = groups.at(-1);
    if (run && last?.run) last.items.push(item);
    else groups.push({ run, items: [item] });
  }
  return groups.flatMap((g, at): (T | Fold<T>)[] => {
    const tail = at === groups.length - 1 ? newest : 1;
    const hidden = g.run ? g.items.slice(1, g.items.length - tail) : [];
    const first = hidden[0];
    if (hidden.length < 2 || !first || open.has(first.key)) return g.items;
    return [...g.items.slice(0, 1), { fold: true, key: first.key, hidden }, ...g.items.slice(g.items.length - tail)];
  });
}
