import { useCallback, useInsertionEffect, useRef } from 'react';

/** `fn` behind one identity for the component's life, calling the latest render's `fn`: a handler a memoized row can
 * take without drawing again each time its list does. Call it from events, never while rendering. */
export function useEvent<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const latest = useRef(fn);
  useInsertionEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: A) => latest.current(...args), []);
}
