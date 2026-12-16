// The walk over a btrfs tree that measures what is stored: it opens each folder and asks the filesystem about each file
// (utils/stored.ts reads what it answers).
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { dlopen, FFIType, ptr } from 'bun:ffi';
import { Context, Effect, Layer } from 'effect';
import { storedBytes, type Ioctl } from './utils/stored.ts';

const DIR = constants.O_RDONLY | constants.O_DIRECTORY;

interface Stored {
  // Whether `path` is on btrfs and readable this way (root): a search on its own inode works.
  readonly isBtrfs: (path: string, io?: Ioctl) => Effect.Effect<boolean>;
  // {folder relative to base ('' = base): bytes stored} for folders down to `depth`, deeper ones added to their
  // ancestor at `depth`. `seen` carries extents already counted (across calls, so agents never count one twice); `skip`
  // holds mount points left out (du -x).
  readonly walk: (
    base: string,
    depth: number,
    seen: Set<bigint>,
    skip?: ReadonlySet<string>,
    io?: Ioctl,
  ) => Effect.Effect<Record<string, number>>;
}

export class StorageStoredService extends Context.Service<StorageStoredService, Stored>()(
  'agentlab/storage/StorageStoredService',
) {
  static make(): Stored {
    let libc: Ioctl | undefined;
    const ioctl: Ioctl = (fd, request, buf) => {
      // opened on first use: the tests never need it
      libc ??= (() => {
        try {
          const lib = dlopen('libc.so.6', {
            ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
          });
          return (f: number, r: bigint, b: Uint8Array) => lib.symbols.ioctl(f, r, ptr(b));
        } catch {
          return () => -1; // no glibc here: nothing reads as btrfs, so the breakdown falls back to du
        }
      })();
      return libc(fd, request, buf);
    };

    return {
      isBtrfs: (path, io = ioctl) =>
        Effect.sync(() => {
          let fd: number;
          try {
            fd = openSync(path, DIR);
          } catch {
            return false;
          }
          try {
            return storedBytes(fd, BigInt(fstatSync(fd, { bigint: true }).ino), new Set(), io) !== undefined;
          } finally {
            closeSync(fd);
          }
        }),
      walk: (base, depth, seen, skip = new Set(), io = ioctl) =>
        Effect.sync(() => {
          const sizes: Record<string, number> = {};
          const visit = (fd: number, rel: string, level: number): number => {
            let here = 0;
            let entries: string[];
            try {
              entries = readdirSync(`/proc/self/fd/${fd}`).sort();
            } catch {
              return 0;
            }
            for (const name of entries) {
              try {
                const at = `/proc/self/fd/${fd}/${name}`;
                const st = lstatSync(at, { bigint: true });
                if (st.isDirectory()) {
                  const child = rel ? `${rel}/${name}` : name;
                  if (skip.has(join(base, child))) continue;
                  const sub = openSync(at, DIR | constants.O_NOFOLLOW);
                  try {
                    here += visit(sub, child, level + 1);
                  } finally {
                    closeSync(sub);
                  }
                } else {
                  here += storedBytes(fd, st.ino, seen, io) ?? 0; // files, and symlinks (a target is stored inline)
                }
              } catch {
                continue;
              }
            }
            if (level <= depth) sizes[rel] = here;
            return here;
          };
          const fd = openSync(base, DIR);
          try {
            if (fstatSync(fd).isDirectory()) visit(fd, '', 0);
          } finally {
            closeSync(fd);
          }
          return sizes;
        }),
    };
  }

  static readonly layer: Layer.Layer<StorageStoredService> = Layer.sync(StorageStoredService, () =>
    StorageStoredService.of(StorageStoredService.make()),
  );
}
