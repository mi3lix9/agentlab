// Where the bar's back goes. React Router numbers the hub's own history entries (`history.state.idx`, 0 for the page
// the hub was opened on), so a page with a number above 0 has a hub page behind it: back returns there, as the
// browser's back and iOS's edge swipe do. A page opened directly (a deep link, a push, a bookmark) has none: back goes
// up to the screen's parent in its place, so the browser's back afterwards leaves the hub as it would have.

/** How many of the hub's own entries lie behind the current one. */
export function stepsIn(state: unknown): number {
  const idx = (state as { idx?: unknown } | null)?.idx;
  return typeof idx === 'number' && idx > 0 ? idx : 0;
}

/** The bar's back: -1 for one step back through the hub's history, or the parent to go up to in place. */
export function backStep(state: unknown, parent: string): -1 | string {
  return stepsIn(state) > 0 ? -1 : parent;
}

/** What the back button names: the title of the screen it returns to when the hub knows it, else the parent's. */
export function backLabel(state: unknown, titles: Readonly<Record<number, string>>, parent: string): string {
  const steps = stepsIn(state);
  return (steps > 0 && titles[steps - 1]) || parent;
}
