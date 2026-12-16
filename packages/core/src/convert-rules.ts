// An ext4 -> btrfs conversion in words: one wording for `agentctl status` and the hub's storage page.
import { gigabytes } from './size-rules.ts';

// What a conversion reports (agentctl's progress file, as the hub gets it).
export interface ConvertShape {
  state: string; // starting, copying, waiting, switching, paused, blocked or done
  why?: string; // paused: what stopped it; blocked: the package it waits for
  data?: number; // bytes on the ext4 disk when the copy began
  copied?: number; // bytes this pass so far
  eta?: number; // s left, 0 unknown
  passes?: number; // 1 the bulk copy, more the catch-up passes
  fresh?: boolean; // the pass began on an empty image: copied / data is how far it is
  busy?: string[]; // while waiting: the agents mid-turn
}

// What each caller tells people to do when a conversion is stuck.
export interface ConvertHints {
  interrupted: string;
  paused: string; // appended to 'Paused: why'
  blocked: string; // appended to 'Waiting for package'
}

export interface ConvertWords {
  text: string; // '' once done
  value?: number | null; // how far for a bar: null under way with the amount unknown, undefined no bar
  stuck: boolean; // until someone acts
}

const ACTIVE = new Set(['starting', 'copying', 'waiting', 'switching']);

// A duration in ms as "5 min", or hours from 90 min on.
export function minutes(ms: number): string {
  return ms < 5_400_000 ? `${Math.max(1, Math.round(ms / 60_000))} min` : `${(ms / 3_600_000).toFixed(0)} h`;
}

export function convertWords(c: ConvertShape, running: boolean, hints: ConvertHints): ConvertWords {
  if (!running && ACTIVE.has(c.state)) {
    return { text: `Stopped (interrupted): ${hints.interrupted}`, stuck: true };
  }
  switch (c.state) {
    case 'starting':
      return { text: 'Starting', value: null, stuck: false };
    case 'copying': {
      const copied = c.copied ?? 0;
      if (!c.fresh || !c.data) {
        return {
          text: `Catching up (pass ${c.passes ?? 1}) · ${gigabytes(copied, 1)} GB so far`,
          value: null,
          stuck: false,
        };
      }
      const pct = Math.min(99, Math.floor((100 * copied) / c.data));
      const left = c.eta ? ` · ~${minutes(c.eta * 1000)} left` : '';
      const sizes = `${gigabytes(copied, 0)} of ${gigabytes(c.data, 0)} GB`;
      return { text: `Copying ${pct}% · ${sizes}${left}`, value: pct, stuck: false };
    }
    case 'waiting': {
      const busy = c.busy ?? [];
      return {
        text: `Copied · switches when its agents are idle${busy.length ? ` (${busy.join(', ')} mid-turn)` : ''}`,
        value: 100,
        stuck: false,
      };
    }
    case 'switching':
      return { text: 'Switching (back in seconds)', value: 100, stuck: false };
    case 'paused':
      return { text: `Paused: ${c.why || 'stopped'}${hints.paused}`, stuck: true };
    case 'blocked':
      return { text: `Waiting for ${c.why || 'a package'}${hints.blocked}`, stuck: true };
    default:
      return { text: '', stuck: false };
  }
}
