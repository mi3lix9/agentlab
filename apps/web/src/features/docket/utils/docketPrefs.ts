import { useCallback, useMemo, useState } from 'react';

// How each person likes to see Docket, kept in their browser: storage can be off (a private tab) or full, so every
// read and write may fail and the page works without it.

function read(key: string): string | null {
  try {
    return localStorage.getItem(`docket.${key}`);
  } catch {
    return null;
  }
}

function write(key: string, value: string) {
  try {
    localStorage.setItem(`docket.${key}`, value);
  } catch {
    /* not kept: it still applies on this page */
  }
}

/** The last board opened (its key), '' before one was. */
export const lastBoard = () => read('board') ?? '';
export const keepBoard = (key: string) => {
  write('board', key);
};

/** Which of a list's sections are folded, remembered under `key`; `fallback` until one is folded or opened. */
export function useFolded(key: string, fallback: string[]): [Set<string>, (section: string) => void] {
  const [folded, setFolded] = useState<string[]>(() => {
    try {
      const kept: unknown = JSON.parse(read(key) ?? 'null');
      return Array.isArray(kept) ? kept.filter((k): k is string => typeof k === 'string') : fallback;
    } catch {
      return fallback;
    }
  });
  const set = useMemo(() => new Set(folded), [folded]);
  // one function for the list's life, so its sections need not draw again when another one folds
  const fold = useCallback(
    (section: string) => {
      setFolded((was) => {
        const next = was.includes(section) ? was.filter((k) => k !== section) : [...was, section];
        write(key, JSON.stringify(next));
        return next;
      });
    },
    [key],
  );
  return [set, fold];
}

/** A remembered choice among `options`, `fallback` until one is made. */
export function usePref<V extends string>(key: string, options: readonly V[], fallback: V): [V, (v: V) => void] {
  const [value, setValue] = useState<V | null>(() => {
    const kept = read(key);
    return options.find((o) => o === kept) ?? null;
  });
  return [
    value ?? fallback,
    (v: V) => {
      setValue(v);
      write(key, v);
    },
  ];
}

/** What a card shows, beyond its identifier, title and assignee. */
export const CARD_PROPS = ['priority', 'estimate', 'labels', 'pr', 'comments', 'subs', 'due', 'created'] as const;
export type CardProp = (typeof CARD_PROPS)[number];

/** How the board shows: the cards' properties, empty columns, and how far back Done goes. */
export interface Display {
  props: CardProp[];
  empty: boolean; // empty columns show as columns, else in the Hidden columns list
  done: 'week' | 'all'; // Done shows the past week, or everything
}

export const DEFAULT_DISPLAY: Display = { props: [...CARD_PROPS], empty: false, done: 'week' };

/** A kept Display, its unknown or missing parts the defaults. */
export function displayOf(kept: unknown): Display {
  const k = (kept && typeof kept === 'object' ? kept : {}) as Record<string, unknown>;
  const props = Array.isArray(k.props)
    ? CARD_PROPS.filter((p) => (k.props as unknown[]).includes(p))
    : DEFAULT_DISPLAY.props;
  return {
    props,
    empty: typeof k.empty === 'boolean' ? k.empty : DEFAULT_DISPLAY.empty,
    done: k.done === 'all' || k.done === 'week' ? k.done : DEFAULT_DISPLAY.done,
  };
}

/** The person's display options, kept in their browser. */
export function useDisplay(): [Display, (change: Partial<Display>) => void] {
  const [display, setDisplay] = useState<Display>(() => {
    try {
      return displayOf(JSON.parse(read('display') ?? 'null'));
    } catch {
      return DEFAULT_DISPLAY;
    }
  });
  return [
    display,
    (change: Partial<Display>) => {
      const next = { ...display, ...change };
      setDisplay(next);
      write('display', JSON.stringify(next));
    },
  ];
}
