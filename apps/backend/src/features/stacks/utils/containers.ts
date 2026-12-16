// containers.json: the stacks and containers as the watcher last saw them. This feature writes it, and everyone else
// reads it through containersOf.
import { Containers } from '@agentlab/core/host';
import type { WatchStore } from '@/core/watch-folder.ts';

const FILE = 'containers.json';

// The last snapshot, or undefined before the first (or when the file is not a snapshot).
export function containersOf(store: WatchStore): Containers | undefined {
  const parsed = Containers.safeParse(store.load(FILE));
  return parsed.success ? parsed.data : undefined;
}

export function saveContainers(store: WatchStore, containers: Containers): void {
  store.dump(FILE, containers);
}
