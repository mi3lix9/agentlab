import { useEffect, useReducer, useRef, useState } from 'react';

/** The current epoch ms, refreshed every `everyMs`. */
export function useNow(everyMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => {
      setNow(Date.now());
    }, everyMs);
    return () => {
      clearInterval(t);
    };
  }, [everyMs]);
  return now;
}

// one clock per period, shared by everything that reads it
const clocks = new Map<number, { now: number; told: Set<() => void>; timer: ReturnType<typeof setInterval> }>();

function listen(everyMs: number, tell: () => void): () => void {
  let clock = clocks.get(everyMs);
  if (!clock) {
    const told = new Set<() => void>();
    const timer = setInterval(() => {
      const ticked = clocks.get(everyMs);
      if (ticked) ticked.now = Date.now();
      for (const t of told) t();
    }, everyMs);
    clock = { now: Date.now(), told, timer };
    clocks.set(everyMs, clock);
  }
  const { told, timer } = clock;
  told.add(tell);
  return () => {
    told.delete(tell);
    if (told.size) return;
    clearInterval(timer);
    clocks.delete(everyMs);
  };
}

// the time that clock last told, or now before it runs
const clockNow = (everyMs: number) => clocks.get(everyMs)?.now ?? Date.now();

/**
 * The current epoch ms on a clock shared by every caller with the same `everyMs`; the caller draws again only
 * when `shown(now)`, what it shows of the time ("3 min ago", today's date), changes. A thousand cards then cost one
 * timer and a few string compares a tick, not a thousand renders.
 */
export function useNowFor(shown: (now: number) => string, everyMs = 30_000): number {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const now = clockNow(everyMs);
  const drawn = useRef({ shown, text: '' });
  useEffect(() => {
    drawn.current = { shown, text: shown(now) };
  });
  useEffect(
    () =>
      listen(everyMs, () => {
        const clock = clocks.get(everyMs);
        if (clock && drawn.current.shown(clock.now) !== drawn.current.text) redraw();
      }),
    [everyMs],
  );
  return now;
}
