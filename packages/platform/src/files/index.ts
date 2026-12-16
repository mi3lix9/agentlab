// Files written whole or not at all: a temporary file beside the target, flushed, then renamed over it. A secret's
// temporary file is 0600 from its creation, so its value is never readable by anyone else, even for a moment. Each write
// is an Effect (...Effect) that fails with a FsError; the plain functions run it and throw the error that caused it.
import {
  appendFileSync,
  closeSync,
  fchownSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Effect, type Scope } from 'effect';
import type { z } from 'zod';
import { edge } from '../io/edge.ts';
import type { FsError } from '../io/errors.ts';
import { failed } from './fs.ts';

export interface WriteOptions {
  mode?: number; // default 0o644
  owner?: { uid: number; gid: number }; // set before the rename, so the file never appears with the wrong owner
}

export const writeFileAtomicEffect = (
  path: string,
  data: string | Uint8Array,
  opts: WriteOptions = {},
): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      const fd = openSync(tmp, 'wx', opts.mode ?? 0o644);
      try {
        try {
          writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
          // on the open file, not its name: in a folder someone else writes, the name could be a link by now
          if (opts.owner) fchownSync(fd, opts.owner.uid, opts.owner.gid);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        renameSync(tmp, path);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    catch: failed('write', path),
  });

export function writeFileAtomic(path: string, data: string | Uint8Array, opts: WriteOptions = {}): void {
  edge.sync(writeFileAtomicEffect(path, data, opts));
}

const LOCK_STALE_MS = 10_000;

// The lock file of `path`, held until the scope closes, so the processes that append to or trim one log never overlap.
const locked = (path: string): Effect.Effect<void, FsError, Scope.Scope> => {
  const lock = `${path}.lock`;
  const take = Effect.try({
    try: () => {
      for (;;) {
        try {
          closeSync(openSync(lock, 'wx'));
          return;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          try {
            // a holder that died leaves its lock behind
            if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true });
          } catch {
            continue;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
        }
      }
    },
    catch: failed('lock', lock),
  });
  const drop = Effect.sync(() => {
    rmSync(lock, { force: true });
  });
  return Effect.acquireRelease(take, () => drop);
};

// One line added to a log; every writer of that log goes through here so a trim never drops it.
export const appendLineEffect = (path: string, line: string): Effect.Effect<void, FsError> =>
  Effect.scoped(
    locked(path).pipe(
      Effect.andThen(
        Effect.try({
          try: () => {
            appendFileSync(path, `${line}\n`);
          },
          catch: failed('append', path),
        }),
      ),
    ),
  );

export function appendLine(path: string, line: string): void {
  edge.sync(appendLineEffect(path, line));
}

// The log cut to its last `keep` lines once it holds more than `above`; lines appended meanwhile wait for the lock.
export const trimLinesEffect = (path: string, keep: number, above: number): Effect.Effect<void, FsError> =>
  Effect.scoped(
    Effect.gen(function* trim() {
      yield* locked(path);
      let lines: string[];
      try {
        lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
      } catch {
        return;
      }
      if (lines.length > above) yield* writeFileAtomicEffect(path, `${lines.slice(-keep).join('\n')}\n`);
    }),
  );

export function trimLines(path: string, keep: number, above: number): void {
  edge.sync(trimLinesEffect(path, keep, above));
}

// The log's lines replaced by what `change` makes of them (undefined: left as it is), under the lock the appends take.
export const rewriteLinesEffect = (
  path: string,
  change: (lines: string[]) => string[] | undefined,
): Effect.Effect<void, FsError> =>
  Effect.scoped(
    Effect.gen(function* rewrite() {
      yield* locked(path);
      let lines: string[];
      try {
        lines = readFileSync(path, 'utf8').split('\n').filter(Boolean);
      } catch {
        return;
      }
      const changed = change(lines);
      if (changed) yield* writeFileAtomicEffect(path, changed.length ? `${changed.join('\n')}\n` : '');
    }),
  );

export function rewriteLines(path: string, change: (lines: string[]) => string[] | undefined): void {
  edge.sync(rewriteLinesEffect(path, change));
}

// A symlink at `path` to `target`, swapped in whole: whoever opens `path` gets the old target or the new, never none.
export const replaceLinkEffect = (target: string, path: string): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      const tmp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      symlinkSync(target, tmp);
      try {
        renameSync(tmp, path);
      } catch (error) {
        rmSync(tmp, { force: true });
        throw error;
      }
    },
    catch: failed('link', path),
  });

export function replaceLink(target: string, path: string): void {
  edge.sync(replaceLinkEffect(target, path));
}

export const writeJsonAtomicEffect = (
  path: string,
  value: unknown,
  opts: WriteOptions = {},
): Effect.Effect<void, FsError> => writeFileAtomicEffect(path, `${JSON.stringify(value, null, 2)}\n`, opts);

export function writeJsonAtomic(path: string, value: unknown, opts: WriteOptions = {}): void {
  edge.sync(writeJsonAtomicEffect(path, value, opts));
}

// A secret file: 0600 (or the mode given), the value with one trailing newline.
export const writeSecretEffect = (path: string, value: string, opts: WriteOptions = {}): Effect.Effect<void, FsError> =>
  writeFileAtomicEffect(path, `${value.trim()}\n`, { ...opts, mode: opts.mode ?? 0o600 });

export function writeSecret(path: string, value: string, opts: WriteOptions = {}): void {
  edge.sync(writeSecretEffect(path, value, opts));
}

// A JSON file checked against its schema; undefined when it is missing. A file that doesn't fit is an error.
export function readJson<S extends z.ZodType>(path: string, schema: S): z.output<S> | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return schema.parse(JSON.parse(text));
}

// A file another program writes (it may be missing or unreadable): its text, else undefined.
export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

// The JSON in a file another program writes; undefined when it is missing or broken (callers check its shape).
export function readJsonLoose(path: string): unknown {
  const text = readText(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
