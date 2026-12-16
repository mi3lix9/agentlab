import type { Event } from '@agentlab/core/hub-parts';

/** Worth seeing on System: what failed that no later run of the same kind put right, and storage work (a disk filling,
 * a conversion copying). `all` is newest first. */
export const notable = (e: Event, i: number, all: readonly Event[]) =>
  e.group === 'storage' ||
  (e.ok === false && !all.slice(0, i).some((n) => n.ok === true && n.kind === e.kind && n.source === e.source));
