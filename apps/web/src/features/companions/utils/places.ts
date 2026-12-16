import type { Channel } from '@agentlab/core/hub-companions';

// Vacation mode's "Where it answers": the channels the companion is in first, then the ones it is not in, each by name.

// More channels than this and the page offers a search.
export const SEARCH_FROM = 8;

const byName = (a: Channel, b: Channel) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });

/** The channels matching `q` (a part of a name, any case), split into those the companion is in and those it is not. */
export function placesOf(channels: readonly Channel[], q: string): { inIt: Channel[]; notIn: Channel[] } {
  const word = q.trim().replace(/^#/, '').toLowerCase();
  const found = channels.filter((c) => c.name.toLowerCase().includes(word));
  return {
    inIt: found.filter((c) => c.member).toSorted(byName),
    notIn: found.filter((c) => !c.member).toSorted(byName),
  };
}

/** Whether a place is on: everything is, but what the owner turned off. */
export const placeOn = (off: readonly string[], id: string) => !off.includes(id);

/** The turned-off list with `id` switched on or off (each place once). */
export const withPlace = (off: readonly string[], id: string, on: boolean) =>
  on ? off.filter((p) => p !== id) : off.includes(id) ? [...off] : [...off, id];
