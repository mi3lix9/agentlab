// Root's file access inside agent-controlled folders, never following the agent's symlinks or opening FIFOs: each
// folder is opened O_NOFOLLOW and everything below it is reached through /proc/self/fd/<fd>/<name> (openat's
// equivalent). @agentlab/platform/files' safe module (the host's) takes this over once it lands.
import { writeFileAtomic } from '@agentlab/platform/files';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import {
  closeSync,
  constants,
  fchownSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  unlinkSync,
  type Stats,
} from 'node:fs';
import { join } from 'node:path';
import { AGENT_UID, Util, type UtilApi } from '@/core/util.ts';
import { blocked, changed, fileName, isNotDirectory, NotAFolder, pathParts } from './utils/agentfolder.ts';

const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

const at = (fd: number, name: string): string => `/proc/self/fd/${fd}/${fileName(name)}`;

// An opened folder of an agent's files.
export interface FolderHandle {
  readonly close: Effect.Effect<void>;
  readonly names: (suffix?: string) => Effect.Effect<string[]>;
  readonly isFile: (name: string) => Effect.Effect<boolean>;
  readonly mtime: (name: string) => Effect.Effect<number>;
  readonly exists: (name: string) => Effect.Effect<boolean>;
  readonly read: (name: string, limit?: number) => Effect.Effect<string | null>;
  // agent-written: callers check the shape
  readonly readJson: (name: string) => Effect.Effect<unknown>;
  readonly write: (name: string, text: string, uid?: number, mode?: number) => Effect.Effect<void>;
  readonly writeJson: (name: string, data: unknown, uid?: number, mode?: number) => Effect.Effect<void>;
  readonly remove: (name: string) => Effect.Effect<void>;
}

export interface AgentsFolder {
  // the folder `rel` below `base`, made where missing when `create` (each new part the agent's)
  readonly open: (base: string, rel: string, create?: boolean, uid?: number) => Effect.Effect<FolderHandle>;
  // the folder `rel` inside an agent's `home`, for the length of `use`
  readonly within: <A, E, R>(
    home: string,
    rel: string,
    create: boolean,
    use: (folder: FolderHandle) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  // `rel` below `base`, made where missing (each new part the agent's); a link or a file in the way fails NotAFolder
  readonly dir: (base: string, rel: string, create?: boolean, uid?: number) => Effect.Effect<SafeFolder, NotAFolder>;
  // ENOTDIR (O_NOFOLLOW on a link, or a file) as NotAFolder naming the part in the way; other errors as they are
  readonly notAFolder: (base: string, rel: string, error: unknown) => Effect.Effect<unknown>;
  // a step on one agent's files that met a link or a file where a folder belongs: warned, and apply goes on
  readonly refused: <A, E, R>(step: Effect.Effect<A, E, R>) => Effect.Effect<A | undefined, E, R>;
}

export class AgentsFolderService extends Context.Service<AgentsFolderService, AgentsFolder>()(
  'agentlab/agents/AgentsFolderService',
) {
  static make(util: UtilApi): AgentsFolder {
    // contents of a regular file, else null
    const readFile = (fd: number, name: string, limit: number): string | null => {
      let file: number;
      try {
        file = openSync(at(fd, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch {
        return null;
      }
      try {
        if (!fstatSync(file).isFile()) return null;
        const buf = Buffer.alloc(limit);
        let got = 0;
        while (got < limit) {
          const n = readSync(file, buf, got, limit - got, null);
          if (n <= 0) break;
          got += n;
        }
        return buf.subarray(0, got).toString('utf8');
      } finally {
        closeSync(file);
      }
    };

    const stat = (fd: number, name: string): Stats | undefined => {
      try {
        return lstatSync(at(fd, name));
      } catch {
        return undefined;
      }
    };

    const handle = (fd: number): FolderHandle => ({
      close: Effect.sync(() => {
        closeSync(fd);
      }),
      names: (suffix = '') =>
        Effect.sync(() =>
          readdirSync(`/proc/self/fd/${fd}`)
            .filter((n) => n.endsWith(suffix))
            .sort(),
        ),
      isFile: (name) => Effect.sync(() => stat(fd, name)?.isFile() === true),
      mtime: (name) => Effect.sync(() => (stat(fd, name)?.mtimeMs ?? 0) / 1000),
      exists: (name) => Effect.sync(() => stat(fd, name) !== undefined),
      read: (name, limit = 65536) => Effect.sync(() => readFile(fd, name, limit)),
      readJson: (name) =>
        Effect.sync(() => {
          const text = readFile(fd, name, 65536);
          if (!text) return null;
          try {
            return JSON.parse(text) as unknown;
          } catch {
            return null;
          }
        }),
      write: (name, text, uid = AGENT_UID, mode = 0o644) =>
        Effect.sync(() => {
          writeFileAtomic(at(fd, name), text, { mode, owner: { uid, gid: uid } });
        }),
      writeJson: (name, data, uid = AGENT_UID, mode = 0o644) =>
        Effect.sync(() => {
          writeFileAtomic(at(fd, name), JSON.stringify(data), { mode, owner: { uid, gid: uid } });
        }),
      remove: (name) =>
        Effect.sync(() => {
          try {
            unlinkSync(at(fd, name));
          } catch {
            // gone already, a folder, or not ours to remove
          }
        }),
    });

    // the folder of `part` below `fd`, made (the agent's) where missing and `create`
    const step = (fd: number, part: string, create: boolean, uid: number): Effect.Effect<number> =>
      Effect.try({
        try: () => openSync(at(fd, part), DIR_FLAGS),
        catch: (error) => error as NodeJS.ErrnoException,
      }).pipe(
        Effect.catch((error) =>
          error.code !== 'ENOENT' || !create
            ? Effect.die(error)
            : Effect.sync(() => {
                mkdirSync(at(fd, part), 0o755);
                const made = openSync(at(fd, part), DIR_FLAGS);
                fchownSync(made, uid, uid);
                return made;
              }),
        ),
      );

    const open = (base: string, rel: string, create = false, uid = AGENT_UID): Effect.Effect<FolderHandle> =>
      Effect.gen(function* opening() {
        let fd = yield* Effect.sync(() => openSync(base, DIR_FLAGS));
        yield* Effect.gen(function* walking() {
          for (const part of yield* Effect.sync(() => pathParts(rel))) {
            const next = yield* step(fd, part, create, uid);
            closeSync(fd);
            fd = next;
          }
        }).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              closeSync(fd);
            }),
          ),
        );
        return handle(fd);
      });

    const notAFolder = (base: string, rel: string, error: unknown): Effect.Effect<unknown> =>
      Effect.sync(() => {
        if (!isNotDirectory(error)) return error;
        const want = join(base, rel);
        let path = base;
        for (const part of ['', ...rel.split('/').filter(Boolean)]) {
          path = join(path, part);
          const st = lstatSync(path, { throwIfNoEntry: false });
          if (st && !st.isDirectory()) return blocked(want, path, st.isSymbolicLink());
        }
        return changed(want);
      });

    return {
      open,
      within: (home, rel, create, use) =>
        Effect.acquireUseRelease(open(home, rel, create), use, (folder) => folder.close),
      dir: (base, rel, create = true, uid = AGENT_UID) =>
        Effect.try({ try: () => new SafeFolder(base, rel, { create, uid }), catch: (error) => error }).pipe(
          Effect.catch((error) =>
            Effect.flatMap(notAFolder(base, rel, error), (found) =>
              found instanceof NotAFolder ? Effect.fail(found) : Effect.die(found),
            ),
          ),
        ),
      notAFolder,
      refused: (attempt) =>
        attempt.pipe(
          Effect.catchIf(
            (error): error is typeof error & NotAFolder => error instanceof NotAFolder,
            (error) => Effect.as(util.warn(error.message), undefined),
          ),
        ),
    };
  }

  static layer: Layer.Layer<AgentsFolderService, never, Util> = Layer.effect(
    AgentsFolderService,
    Effect.gen(function* made() {
      return AgentsFolderService.of(AgentsFolderService.make(yield* Util));
    }),
  );
}
