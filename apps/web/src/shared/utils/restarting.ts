import { useEffect, useState, useSyncExternalStore } from 'react';

/** How long a restart may take before it reads as still down. */
const GRACE_MS = 90_000;

interface Asked {
  at: number; // Date.now() when the hub took it
  started: number; // what `started` was then
}

// restarts asked for in this tab, by what was restarted: they outlive a page change
const asked = new Map<string, Asked>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

export type RestartState = 'restarting' | 'down' | null;

/** How a restart of `key` goes: `restarting` from `begin()` (once the hub took it) until it is `up` with a `started`
 * that grew (anything that grows when it starts again), then nothing; `down` while it is not up after 90 s. */
export function useRestart(key: string, up: boolean, started: number): { state: RestartState; begin: () => void } {
  const entry = useSyncExternalStore(subscribe, () => asked.get(key));
  const [late, setLate] = useState<Asked | null>(null);
  useEffect(() => {
    if (!entry) return;
    const timer = setTimeout(
      () => {
        setLate(entry);
      },
      Math.max(0, entry.at + GRACE_MS - Date.now()),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [entry]);
  const over = late !== null && late === entry;
  const done = !!entry && up && (started > entry.started || over);
  useEffect(() => {
    if (done && asked.get(key) === entry) {
      asked.delete(key);
      changed();
    }
  }, [done, key, entry]);
  return {
    state: !entry || done ? null : over ? 'down' : 'restarting',
    begin: () => {
      asked.set(key, { at: Date.now(), started });
      changed();
    },
  };
}
