// The package-file dedupe: identical package files across an agent's workspace and home become one inode (the rules
// and the `find` command are utils/dedupe.ts).
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, linkSync, readSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { replaceFile, SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { file, findCommand, inodeOf, parseFile, type Group } from './utils/dedupe.ts';

// A file find listed, reached again from its top folder part by part (never through a link the agent planted since).
interface Spot {
  folder: SafeFolder;
  name: string;
}

export interface CleanupDedupe {
  // [files linked, bytes freed] across `tops` (an agent's workspace and home: one disk). Only files with the same size,
  // owner, mode, device and content become one inode.
  readonly dedupe: (tops: readonly string[], dry?: boolean, now?: number) => Effect.Effect<[number, number]>;
  // The file at `path` (inode `inode`) replaced by a hard link to `kept` (inode `keptInode`), both reached from `tops`
  // through open folders and checked to still be those inodes, so a folder swapped for a link since find listed them
  // never makes root link or replace a file outside the agent's own; false when it wasn't done.
  readonly share: (
    tops: readonly string[],
    kept: string,
    keptInode: string,
    path: string,
    inode: string,
  ) => Effect.Effect<boolean>;
}

export class CleanupDedupeService extends Context.Service<CleanupDedupeService, CleanupDedupe>()(
  'agentlab/cleanup/CleanupDedupeService',
) {
  static make(): CleanupDedupe {
    const buffer = Buffer.alloc(1 << 20); // one for every file: tens of thousands are hashed in a run

    const spot = (tops: readonly string[], path: string): Spot | undefined => {
      const top = tops.find((t) => path.startsWith(`${t}/`));
      if (top === undefined) return undefined;
      const rel = path.slice(top.length + 1);
      const up = dirname(rel);
      try {
        return { folder: new SafeFolder(top, up === '.' ? '' : up), name: basename(rel) };
      } catch {
        return undefined;
      }
    };

    // The content hash of the regular file at `at`, only while it is still the inode find saw.
    const digest = (at: Spot, inode: string): string | undefined => {
      const fd = at.folder.openFile(at.name);
      if (fd === undefined) return undefined;
      const hash = createHash('sha256');
      try {
        if (String(fstatSync(fd).ino) !== inode) return undefined;
        for (;;) {
          const n = readSync(fd, buffer, 0, buffer.length, null);
          if (!n) break;
          hash.update(buffer.subarray(0, n));
        }
      } finally {
        closeSync(fd);
      }
      return hash.digest('hex');
    };

    const share = (tops: readonly string[], kept: string, keptInode: string, path: string, inode: string): boolean => {
      const from = spot(tops, kept);
      const to = spot(tops, path);
      try {
        if (!from || !to || inodeOf(from.folder.lstat(from.name)) !== keptInode) return false;
        if (inodeOf(to.folder.lstat(to.name)) !== inode) return false;
        const tmp = `${to.name}.agentlab-link`;
        try {
          linkSync(from.folder.path(from.name), to.folder.path(tmp));
        } catch {
          return false;
        }
        if (inodeOf(to.folder.lstat(tmp)) !== keptInode) {
          to.folder.remove(tmp); // link() hard-links a symlink itself: not the file that was checked
          return false;
        }
        try {
          replaceFile(to.folder.path(tmp), to.folder.path(to.name));
        } catch {
          to.folder.remove(tmp);
          return false;
        }
        return true;
      } finally {
        from?.folder.close();
        to?.folder.close();
      }
    };

    // Every package file of `tops`, grouped by shape and inode.
    const grouped = (tops: readonly string[], now: number): Effect.Effect<Map<string, Group>> =>
      Effect.promise(async () => {
        const byShape = new Map<string, Group>();
        const there = tops.filter((t) => existsSync(t));
        if (!there.length) return byShape;
        const proc = Bun.spawn(findCommand(there), { stdout: 'pipe', stderr: 'ignore', stdin: 'ignore' });
        const decoder = new TextDecoder();
        let partial = '';
        for await (const chunk of proc.stdout) {
          const records = (partial + decoder.decode(chunk, { stream: true })).split('\0');
          partial = records.pop() ?? '';
          for (const r of records) {
            const f = parseFile(r);
            if (f) file(byShape, f, now);
          }
        }
        await proc.exited;
        return byShape;
      });

    return {
      dedupe: (tops, dry = false, now = Date.now()) =>
        Effect.gen(function* deduping() {
          const byShape = yield* grouped(tops, now);
          return yield* Effect.sync((): [number, number] => {
            let linked = 0;
            let freed = 0;
            for (const { size, inodes } of byShape.values()) {
              if (inodes.size < 2) continue;
              const keep = new Map<string, [string, string]>(); // content -> path and inode everyone else will share
              for (const [inode, { nlink, paths }] of inodes) {
                const first = paths[0] ?? '';
                const at = spot(tops, first);
                let key: string | undefined;
                try {
                  key = at && digest(at, inode);
                } catch {
                  key = undefined;
                } finally {
                  at?.folder.close();
                }
                if (key === undefined) continue;
                const kept = keep.get(key);
                if (kept === undefined) {
                  keep.set(key, [first, inode]);
                  continue;
                }
                let done = 0;
                for (const p of paths) {
                  if (!dry && !share(tops, kept[0], kept[1], p, inode)) continue;
                  done += 1;
                }
                linked += done;
                if (done === nlink) freed += size; // the old inode goes only once nothing points to it
              }
            }
            return [linked, freed];
          });
        }),
      share: (tops, kept, keptInode, path, inode) => Effect.sync(() => share(tops, kept, keptInode, path, inode)),
    };
  }

  static readonly layer: Layer.Layer<CleanupDedupeService> = Layer.sync(CleanupDedupeService, () =>
    CleanupDedupeService.make(),
  );
}
