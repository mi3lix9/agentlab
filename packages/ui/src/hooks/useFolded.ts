import { useCallback, useState } from 'react';

const KEY = 'hub.folded';

// every page's folded groups as "page:group"; nothing when the browser keeps no storage (a private tab, blocked data)
function read(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function write(all: string[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // not remembered: the groups open again next time
  }
}

/** The groups this viewer folded away on `page`, remembered in this browser: the set, and fold(group, folded). */
export function useFolded(page: string): [ReadonlySet<string>, (group: string, folded: boolean) => void] {
  const prefix = `${page}:`;
  const [folded, setFolded] = useState(
    () => new Set(read().flatMap((k) => (k.startsWith(prefix) ? [k.slice(prefix.length)] : []))),
  );
  const fold = useCallback(
    (group: string, on: boolean) => {
      const next = new Set(folded);
      if (on) next.add(group);
      else next.delete(group);
      setFolded(next);
      write([...read().filter((k) => !k.startsWith(prefix)), ...[...next].map((g) => prefix + g)]);
    },
    [folded, prefix],
  );
  return [folded, fold];
}
