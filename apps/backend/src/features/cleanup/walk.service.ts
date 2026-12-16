// Folder walks the cleanup shares: what is in a folder, when anything in it last changed, and what removing it frees.
// Agents' folders are walked through open folder handles (SafeFolder), so a link an agent plants is never followed. The
// walks are synchronous: a handle is closed with `using` where it is opened.
import { lstatSync, readdirSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_DEPTH, SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Layer } from 'effect';
import type { Entry } from './utils/walk.ts';

export interface Walk {
  readonly entries: (dir: string) => Entry[];
  // a folder an install brings back: node_modules, or a Python environment by any name (its pyvenv.cfg says so)
  readonly rebuildableIn: (parent: SafeFolder, name: string) => boolean;
  // the folder `rel` below `base` opened without following links, or undefined when it isn't a real folder there
  readonly open: (base: string | SafeFolder, rel: string) => SafeFolder | undefined;
  // the newest modification time under `top`, not looking inside rebuildable folders
  readonly newest: (top: string) => number;
  readonly newestIn: (top: SafeFolder) => number;
  // space removing `path` gives back: files linked elsewhere too (bun's store) free nothing
  readonly size: (path: string) => number;
  // `name` in an open folder removed with all it holds, never through a link; the space it gave back
  readonly removeTree: (parent: SafeFolder, name: string) => number;
  // the working folders of the processes /proc (the host's) shows, as each process sees them
  readonly cwds: (proc?: string) => string[];
}

export class CleanupWalkService extends Context.Service<CleanupWalkService, Walk>()(
  'agentlab/cleanup/CleanupWalkService',
) {
  static make(): Walk {
    const entries = (dir: string): Entry[] => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .map((e) => ({ name: e.name, path: join(dir, e.name), dir: e.isDirectory(), link: e.isSymbolicLink() }))
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      } catch {
        return [];
      }
    };

    const rebuildableIn = (parent: SafeFolder, name: string): boolean => {
      if (name === 'node_modules') return true;
      try {
        using sub = parent.folder(name);
        return sub.isFile('pyvenv.cfg');
      } catch {
        return false;
      }
    };

    const open = (base: string | SafeFolder, rel: string): SafeFolder | undefined => {
      try {
        return new SafeFolder(base, rel);
      } catch {
        return undefined;
      }
    };

    const newestIn = (top: SafeFolder): number => {
      let latest = top.stat().mtimeMs;
      const visit = (folder: SafeFolder, depth: number): void => {
        for (const e of folder.entries()) {
          if (e.dir) {
            if (depth <= 1 || rebuildableIn(folder, e.name)) continue;
            using sub = open(folder, e.name);
            if (sub) visit(sub, depth - 1);
          } else {
            latest = Math.max(latest, folder.mtimeMs(e.name));
          }
        }
      };
      visit(top, MAX_DEPTH);
      return latest;
    };

    const newest = (top: string): number => {
      using folder = new SafeFolder(top, '');
      return newestIn(folder);
    };

    const size = (path: string): number => {
      let total = 0;
      const visit = (dir: string): void => {
        for (const e of entries(dir)) {
          if (e.dir) visit(e.path);
          else {
            try {
              const st = lstatSync(e.path);
              if (st.nlink === 1) total += st.blocks * 512;
            } catch {
              continue;
            }
          }
        }
      };
      visit(path);
      return total;
    };

    return {
      entries,
      rebuildableIn,
      open,
      newest,
      newestIn,
      size,
      removeTree: (parent, name) => parent.removeTree(name),
      cwds: (proc = '/proc') => {
        const out: string[] = [];
        for (const pid of readdirSync(proc).filter((name) => /^\d+$/.test(name))) {
          try {
            out.push(readlinkSync(join(proc, pid, 'cwd')));
          } catch {
            continue; // gone meanwhile, or not ours to read
          }
        }
        return out;
      },
    };
  }

  static readonly layer: Layer.Layer<CleanupWalkService> = Layer.sync(CleanupWalkService, () =>
    CleanupWalkService.make(),
  );
}
