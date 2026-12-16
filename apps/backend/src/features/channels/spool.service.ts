// A companion's spool folder, which the companion controls: any part of a path in it may be a link, swapped at any
// moment. So the service never checks a path and then uses it: it opens the file (or each folder) once and checks
// where that handle really is (the kernel's own path for it, /proc/self/fd), and writes a file through a folder's
// handle (/proc/self/fd/<folder>/<name>, as openat would), so a link swapped in after a check hands over or overwrites
// nothing outside the folder.
import { Context, Effect, Layer } from 'effect';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';
import { errorCode, partsOf, STAGING } from './utils/spool.ts';

const { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = constants;

// A spool folder: its real path, and the files and folders in it reached only through handles checked against it.
export interface SpoolFolder {
  readonly root: string;
  // whether `path` names something inside the folder (by its name alone)
  holds(path: string): boolean;
  // a regular file's bytes, read through the one handle opened for it, or null when it is not a file inside the folder
  read(path: string): Uint8Array | null;
  // `bytes` as file `name` in `folder` (made when missing): its path relative to the folder's root, or null when that is
  // not inside it
  write(folder: string, name: string, bytes: Uint8Array): string | null;
}

export interface SpoolApi {
  open(root: string): SpoolFolder;
  // removes the staging copies not changed for `olderThanMs` (0: all of them, at start, before any is in use): the names
  // removed
  clearStaging(spool: string, olderThanMs: number, now?: number): string[];
  // a folder of the service's own, in the spool's staging area, for one send's or read's files
  stagingFolder(spool: string, id: string): string;
  // a copy of the bytes as file `name` in the numbered folder of a staging folder: its path
  stageFile(staging: string, index: number, name: string, bytes: Uint8Array): string;
  // what a transport saved in a staging folder
  readStaged(file: string): Uint8Array;
  // a staging folder and what is in it, gone
  discard(staging: string): void;
}

export class ChannelsSpoolService extends Context.Service<ChannelsSpoolService, SpoolApi>()(
  'agentlab/channels/ChannelsSpoolService',
  {
    make: Effect.sync((): SpoolApi => {
      const whereIs = (fd: number): string => readlinkSync(`/proc/self/fd/${fd}`);

      const open = (rootPath: string): SpoolFolder => {
        const root = resolve(rootPath);
        const real = (): string => realpathSync(root);
        const within = (fd: number, base: string): boolean => {
          const at = whereIs(fd);
          return at === base || at.startsWith(base + sep);
        };

        // The folder `path` (made when `make`), opened one part at a time, each part's handle checked to be inside; null
        // when it is not a folder inside.
        const folder = (path: string, make: boolean): number | null => {
          const parts = partsOf(root, path);
          if (!parts) return null;
          const base = real();
          let fd = openSync(base, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
          for (const part of parts) {
            const next = `/proc/self/fd/${fd}/${part}`;
            let child: number;
            try {
              if (make) mkdirSync(next); // mkdir never follows a link
            } catch (error) {
              if (errorCode(error) !== 'EEXIST') {
                closeSync(fd);
                return null;
              }
            }
            try {
              child = openSync(next, O_RDONLY | O_DIRECTORY);
            } catch {
              closeSync(fd);
              return null;
            }
            closeSync(fd);
            fd = child;
            if (!within(fd, base)) {
              closeSync(fd);
              return null;
            }
          }
          return fd;
        };

        return {
          root,
          holds: (path) => partsOf(root, path) !== null,
          read: (path) => {
            if (!partsOf(root, path)?.length) return null;
            let fd: number;
            try {
              fd = openSync(resolve(root, path), O_RDONLY | O_NONBLOCK); // a FIFO never blocks the service
            } catch {
              return null;
            }
            try {
              if (!fstatSync(fd).isFile() || !within(fd, real())) return null;
              return readFileSync(fd);
            } catch {
              return null;
            } finally {
              closeSync(fd);
            }
          },
          write: (folderPath, name, bytes) => {
            const dir = folder(folderPath, true);
            if (dir === null) return null;
            const at = `/proc/self/fd/${dir}/${basename(name)}`;
            let fd: number;
            try {
              try {
                fd = openSync(at, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644);
              } catch (error) {
                if (errorCode(error) !== 'EEXIST') return null;
                fd = openSync(at, O_WRONLY | O_NOFOLLOW | O_NONBLOCK); // one there already: written over, never through a link
              }
            } catch {
              return null;
            } finally {
              closeSync(dir);
            }
            try {
              if (!fstatSync(fd).isFile()) return null;
              ftruncateSync(fd);
              writeFileSync(fd, bytes);
              fchmodSync(fd, 0o644);
              return relative(real(), whereIs(fd));
            } finally {
              closeSync(fd);
            }
          },
        };
      };

      return {
        open,
        clearStaging: (spool, olderThanMs, now = Date.now()) => {
          const dir = join(spool, STAGING);
          let names: string[];
          try {
            names = readdirSync(dir);
          } catch {
            return [];
          }
          return names.filter((name) => {
            try {
              if (olderThanMs && now - lstatSync(join(dir, name)).mtimeMs < olderThanMs) return false;
              rmSync(join(dir, name), { recursive: true, force: true });
              return true;
            } catch {
              return false;
            }
          });
        },
        stagingFolder: (spool, id) => {
          const parent = join(spool, STAGING);
          mkdirSync(parent, { recursive: true, mode: 0o700 });
          return mkdtempSync(join(parent, `${id}-`));
        },
        stageFile: (staging, index, name, bytes) => {
          mkdirSync(join(staging, String(index)));
          const file = join(staging, String(index), name);
          writeFileSync(file, bytes);
          return file;
        },
        readStaged: (file) => readFileSync(file),
        discard: (staging) => {
          rmSync(staging, { recursive: true, force: true });
        },
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
