// The file operations the platform's I/O is made of, each as an Effect that fails with a FsError (the operation, the
// path and the error that caused it). Whole-file replacement and symlink swaps are in index.ts; reads stay plain.
import {
  chmodSync,
  chownSync,
  copyFileSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { MakeDirectoryOptions, Mode } from 'node:fs';
import { Effect } from 'effect';
import { FsError } from '../io/errors.ts';

export const failed = (op: string, path: string) => (cause: unknown) => new FsError({ op, path, cause });

export const mkdir = (path: string, options?: MakeDirectoryOptions | Mode): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      mkdirSync(path, options);
    },
    catch: failed('mkdir', path),
  });

export const writeFile = (path: string, data: string | Uint8Array, encoding?: 'utf8'): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      writeFileSync(path, data, encoding);
    },
    catch: failed('write', path),
  });

export const chmod = (path: string, mode: Mode): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      chmodSync(path, mode);
    },
    catch: failed('chmod', path),
  });

export const chown = (path: string, uid: number, gid: number): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      chownSync(path, uid, gid);
    },
    catch: failed('chown', path),
  });

export const rm = (path: string, options?: { recursive?: boolean; force?: boolean }): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      rmSync(path, options);
    },
    catch: failed('remove', path),
  });

export const copyFile = (from: string, to: string): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      copyFileSync(from, to);
    },
    catch: failed('copy', to),
  });

export const rename = (from: string, to: string): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      renameSync(from, to);
    },
    catch: failed('rename', to),
  });

// A file written and made world-readable (a downloaded attachment).
export const writeReadable = (path: string, data: string | Uint8Array): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      writeFileSync(path, data);
      chmodSync(path, 0o644);
    },
    catch: failed('write', path),
  });

export const unlink = (path: string): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      unlinkSync(path);
    },
    catch: failed('unlink', path),
  });

export const symlink = (target: string, path: string): Effect.Effect<void, FsError> =>
  Effect.try({
    try: () => {
      symlinkSync(target, path);
    },
    catch: failed('symlink', path),
  });
