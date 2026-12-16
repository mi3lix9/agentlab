// The cleanup of the caches in a home (utils/caches.ts has the list and its rules).
import { join } from 'node:path';
import type { CleanupItem } from '@agentlab/core/host';
import { MAX_DEPTH, type SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { CACHE_DAYS, CACHES, newestKept, type Cache, type Use } from './utils/caches.ts';
import { CleanupWalkService, type Walk } from './walk.service.ts';

export interface CleanupCaches {
  // Every cache of CACHES in the home (`home` below `base`, reached without following a link) trimmed; `over`: the home
  // is past its cap, so age doesn't matter. One item per cache that had something to go; `dry` only lists.
  readonly trim: (
    base: string,
    home: string,
    agent: string,
    dry: boolean,
    over: boolean,
    now?: number,
    days?: number,
  ) => Effect.Effect<CleanupItem[]>;
}

export class CleanupCachesService extends Context.Service<CleanupCachesService, CleanupCaches>()(
  'agentlab/cleanup/CleanupCachesService',
) {
  static make(walk: Walk): CleanupCaches {
    const useOf = (parent: SafeFolder, name: string): Use => {
      const use: Use = { last: 0, bytes: 0, linked: false };
      const add = (folder: SafeFolder, entry: string): void => {
        const st = folder.lstat(entry);
        if (!st) return;
        use.last = Math.max(use.last, st.mtimeMs);
        if (st.isDirectory()) return; // its read time is this walk's own
        use.last = Math.max(use.last, st.atimeMs);
        if (st.nlink === 1) use.bytes += st.blocks * 512;
        else use.linked = true;
      };
      const visit = (folder: SafeFolder, depth: number): void => {
        for (const e of folder.entries()) {
          add(folder, e.name);
          if (!e.dir || depth <= 1) continue;
          using sub = walk.open(folder, e.name);
          if (sub) visit(sub, depth - 1);
        }
      };
      add(parent, name);
      using sub = walk.open(parent, name);
      if (sub) visit(sub, MAX_DEPTH);
      return use;
    };

    // The entries of `cache` (open) that go now.
    const staleIn = (cache: SafeFolder, c: Cache, now: number, over: boolean, days: number): [string, Use][] => {
      const names = cache.entries().map((e) => e.name);
      const newest = newestKept(names, c.keep);
      const out: [string, Use][] = [];
      for (const name of names) {
        if (newest.has(name)) continue;
        const use = useOf(cache, name);
        if (c.unlinked && use.linked) continue;
        if (over || now - use.last >= days * DAY_MS) out.push([name, use]);
      }
      return out;
    };

    return {
      trim: (base, home, agent, dry, over, now = Date.now(), days = CACHE_DAYS) =>
        Effect.sync(() => {
          const items: CleanupItem[] = [];
          for (const c of CACHES) {
            using cache = walk.open(base, join(home, c.path));
            if (!cache) continue;
            const stale = staleIn(cache, c, now, over, days);
            if (!stale.length) continue;
            let bytes = 0;
            for (const [name, use] of stale) bytes += dry ? use.bytes : cache.removeTree(name);
            const age = over ? 'the home is past its storage cap' : `untouched ${days} days`;
            const which = c.keep === 'versions' ? 'older entries' : 'entries';
            items.push({
              kind: 'files',
              agent,
              name: `${stale.length} ${which} of ~/${c.path}`,
              outcome: 'cleaned',
              why: `${c.why} (${age})`,
              bytes,
            });
          }
          return items;
        }),
    };
  }

  static readonly layer: Layer.Layer<CleanupCachesService, never, CleanupWalkService> = Layer.effect(
    CleanupCachesService,
    Effect.gen(function* make() {
      const walk = yield* CleanupWalkService;
      return CleanupCachesService.of(CleanupCachesService.make(walk));
    }),
  );
}
