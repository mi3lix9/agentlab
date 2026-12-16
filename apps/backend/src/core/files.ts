// File helpers the targets share: lenient reads (a missing or broken file is its default), whole-file writes, kept
// versions. `Files` is the service; the plain functions below it are what the code that is not on Effect yet calls.
import { writeFileAtomicEffect } from '@agentlab/platform/files';
import { copyFile, failed, mkdir, rm } from '@agentlab/platform/files/fs';
import { edge } from '@agentlab/platform/io/edge';
import type { FsError } from '@agentlab/platform/io/errors';
import { asRecord, pyDumps } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { Refusal } from './answer.ts';

export type Json = Record<string, unknown>;

// What is at a path: a regular file or not, its size, and when it changed (ms, as the system gives it).
export interface Stat {
  readonly file: boolean;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface FilesApi {
  readJson<T>(path: string, fallback: T): Effect.Effect<T>;
  // an object from a JSON file: anything else (missing, broken, a list) reads as {}
  readObject(path: string): Effect.Effect<Json>;
  // the last `limit` lines that parse, newest first
  readJsonl(path: string, limit: number): Effect.Effect<Json[]>;
  // whole or not at all, 0644, in the format the Python hub wrote (json.dumps, indent 1; null: on one line)
  writeJson(path: string, data: unknown, indent?: number | null): Effect.Effect<void, FsError>;
  // overwrites the same inode, so containers that bind-mount the file see the change (and its owner and mode stay)
  writeInPlace(path: string, text: string): Effect.Effect<void, FsError>;
  // kept versions in `folder`, newest first (names are timestamps)
  versions(folder: string): Effect.Effect<string[]>;
  keepVersion(path: string, folder: string, keep: number): Effect.Effect<void, FsError>;
  readVersion(folder: string, version: string): Effect.Effect<string, Refusal | FsError>;
  isFile(path: string): Effect.Effect<boolean>;
  // the tools' own files whole, keeping the mode a file already has; mode: 0o600 for anything private (it is that from
  // the file's creation); the folder is made when missing
  writeText(path: string, text: string, mode?: number): Effect.Effect<void, FsError>;
  // a file's text; fails as the read did (a missing file: ENOENT)
  readText(path: string): Effect.Effect<string, FsError>;
  // the names in a folder, as the system lists them
  list(folder: string): Effect.Effect<string[], FsError>;
  stat(path: string): Effect.Effect<Stat, FsError>;
  // a file's modification time in nanoseconds
  mtimeNs(path: string): Effect.Effect<bigint, FsError>;
  // whether a file or folder is there (a link to nothing is not)
  exists(path: string): Effect.Effect<boolean>;
  // a path with its links resolved
  realPath(path: string): Effect.Effect<string, FsError>;
  // a folder and its parents (private to the person with a mode)
  makeFolder(path: string, mode?: number): Effect.Effect<void, FsError>;
  // the last `bytes` of a file as text, and when it changed (ms)
  tail(path: string, bytes: number): Effect.Effect<{ text: string; mtimeMs: number }, FsError>;
  // a file's bytes copied to another path
  copy(from: string, to: string): Effect.Effect<void, FsError>;
  // a file or folder with all in it, gone; nothing there is no failure
  removeTree(path: string): Effect.Effect<void, FsError>;
}

function stampNow(at = new Date()): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
}

const versionsOf = (folder: string): string[] => {
  try {
    return readdirSync(folder).sort().toReversed();
  } catch {
    return [];
  }
};

const fileThere = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

const modeOf = (path: string): number | undefined => {
  try {
    return statSync(path).mode & 0o777;
  } catch {
    return undefined;
  }
};

const jsonOf = <T>(path: string, fallback: T): T => {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return fallback;
  }
};

const jsonLinesOf = (path: string, limit: number): Json[] => {
  let lines: string[];
  try {
    lines = readFileSync(path, 'utf8').split('\n');
  } catch {
    return [];
  }
  if (lines.at(-1) === '') lines.pop();
  const out: Json[] = [];
  for (const line of lines.slice(-limit)) {
    try {
      const value: unknown = JSON.parse(line);
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) out.push(value as Json);
    } catch {
      // a line being written, or a broken one: skipped
    }
  }
  return out.toReversed();
};

export class Files extends Context.Service<Files, FilesApi>()('agentlab/Files') {
  static make(): FilesApi {
    return {
      readJson: (path, fallback) => Effect.sync(() => jsonOf(path, fallback)),
      readObject: (path) => Effect.sync(() => asRecord(jsonOf<unknown>(path, {}))),
      readJsonl: (path, limit) => Effect.sync(() => jsonLinesOf(path, limit)),
      writeJson: (path, data, indent = 1) =>
        writeFileAtomicEffect(path, pyDumps(data, indent === null ? {} : { indent })),
      writeInPlace: (path, text) =>
        Effect.try({
          try: () => {
            const fd = openSync(path, 'w');
            try {
              writeSync(fd, text);
            } finally {
              closeSync(fd);
            }
          },
          catch: failed('write', path),
        }),
      versions: (folder) => Effect.sync(() => versionsOf(folder)),
      keepVersion: (path, folder, keep) =>
        Effect.gen(function* keeping() {
          if (!fileThere(path)) return;
          yield* mkdir(folder, { recursive: true });
          yield* copyFile(path, join(folder, stampNow()));
          for (const old of versionsOf(folder).slice(keep)) yield* rm(join(folder, old));
        }),
      readVersion: (folder, version) =>
        Effect.gen(function* reading() {
          if (!versionsOf(folder).includes(version)) return yield* Effect.fail(new Refusal('That version is gone.'));
          return yield* Effect.try({
            try: () => readFileSync(join(folder, version), 'utf8'),
            catch: failed('read', join(folder, version)),
          });
        }),
      isFile: (path) => Effect.sync(() => fileThere(path)),
      writeText: (path, text, mode) =>
        Effect.gen(function* writing() {
          yield* mkdir(dirname(path), { recursive: true });
          const kept = mode ?? modeOf(path);
          yield* writeFileAtomicEffect(path, text, kept === undefined ? {} : { mode: kept });
        }),
      readText: (path) => Effect.try({ try: () => readFileSync(path, 'utf8'), catch: failed('read', path) }),
      list: (folder) => Effect.try({ try: () => readdirSync(folder), catch: failed('list', folder) }),
      stat: (path) =>
        Effect.try({
          try: () => {
            const s = statSync(path);
            return { file: s.isFile(), size: s.size, mtimeMs: s.mtimeMs };
          },
          catch: failed('stat', path),
        }),
      mtimeNs: (path) =>
        Effect.try({ try: () => statSync(path, { bigint: true }).mtimeNs, catch: failed('stat', path) }),
      exists: (path) => Effect.sync(() => existsSync(path)),
      realPath: (path) => Effect.try({ try: () => realpathSync(path), catch: failed('resolve', path) }),
      makeFolder: (path, mode) =>
        Effect.suspend(() => mkdir(path, { recursive: true, ...(mode === undefined ? {} : { mode }) })),
      tail: (path, bytes) =>
        Effect.try({
          try: () => {
            const fd = openSync(path, 'r');
            try {
              const size = fstatSync(fd).size;
              const start = Math.max(0, size - bytes);
              const buf = Buffer.alloc(size - start);
              readSync(fd, buf, 0, buf.length, start);
              return { text: buf.toString('utf8'), mtimeMs: statSync(path).mtimeMs };
            } finally {
              closeSync(fd);
            }
          },
          catch: failed('read', path),
        }),
      copy: (from, to) => Effect.suspend(() => copyFile(from, to)),
      removeTree: (path) => rm(path, { recursive: true, force: true }),
    };
  }

  static layer: Layer.Layer<Files> = Layer.sync(Files, () => Files.make());
}

const files = Files.make();

export const readJson = jsonOf;
export const readObject = (path: string): Json => asRecord(jsonOf<unknown>(path, {}));
export const readJsonl = jsonLinesOf;
export const writeJson = (path: string, data: unknown, indent: number | null = 1): void => {
  edge.sync(files.writeJson(path, data, indent));
};
export const writeInPlace = (path: string, text: string): void => {
  edge.sync(files.writeInPlace(path, text));
};
export const versions = versionsOf;
export const keepVersion = (path: string, folder: string, keep: number): void => {
  edge.sync(files.keepVersion(path, folder, keep));
};
export const isFile = fileThere;
export const writeText = (path: string, text: string, mode?: number): void => {
  edge.sync(files.writeText(path, text, mode));
};
// These throw what the system threw (a missing file: ENOENT), as the plain calls they stand for did.
export const fileText = (path: string): string => edge.sync(files.readText(path));
export const folderNames = (folder: string): string[] => edge.sync(files.list(folder));
export const statOf = (path: string): Stat => edge.sync(files.stat(path));
export const mtimeNsOf = (path: string): bigint => edge.sync(files.mtimeNs(path));
export const pathExists = existsSync;
export const realPathOf = (path: string): string => edge.sync(files.realPath(path));
export const makeFolder = (path: string, mode?: number): void => {
  edge.sync(files.makeFolder(path, mode));
};
export const fileTail = (path: string, bytes: number): { text: string; mtimeMs: number } =>
  edge.sync(files.tail(path, bytes));
export const copyFileTo = (from: string, to: string): void => {
  edge.sync(files.copy(from, to));
};
export const removeTree = (path: string): void => {
  edge.sync(files.removeTree(path));
};

// The Refusal when the version is gone, the error that cut the read short otherwise.
export const readVersion = (folder: string, version: string): string => {
  if (!versionsOf(folder).includes(version)) throw new Refusal('That version is gone.');
  return readFileSync(join(folder, version), 'utf8');
};
