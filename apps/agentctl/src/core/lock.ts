// flock(2) on agentctl's lock file: changes wait for each other, and the conversion job takes it for its switch.
import { dlopen, FFIType } from 'bun:ffi';
import { Context, Effect, Layer } from 'effect';
import { closeSync, ftruncateSync, openSync, writeSync } from 'node:fs';

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;

export interface Held {
  fd: number;
  release(): void;
}

export interface LockApi {
  // the lock file opened for appending, or undefined when it can't be (not root): no lock to share
  openLock(path: string): Effect.Effect<number | undefined>;
  // the lock file opened to look at (doctor); undefined when it isn't there
  openRead(path: string): Effect.Effect<number | undefined>;
  // exclusive, without waiting: true when taken
  tryExclusive(fd: number): Effect.Effect<boolean>;
  // shared, without waiting: true when nobody holds it exclusively
  tryShared(fd: number): Effect.Effect<boolean>;
  // what the holder writes into the lock file: its pid and command
  record(fd: number, text: string): Effect.Effect<void>;
  close(fd: number): Effect.Effect<void>;
  // the lock this process took for its change, held until it exits
  hold(fd: number): Effect.Effect<void>;
  // let go of the held lock, so the command this process re-runs (on new code) can take it
  letGo: Effect.Effect<void>;
}

let libc: { symbols: { flock: (fd: number, op: number) => number } } | undefined;
let held: number | undefined; // the lock of this process, whichever Lock holds it

export class Lock extends Context.Service<Lock, LockApi>()('agentlab/Lock') {
  static make(): LockApi {
    const flock = (fd: number, op: number): boolean => {
      libc ??= dlopen('libc.so.6', { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
      return libc.symbols.flock(fd, op) === 0;
    };

    const opened = (path: string, flags: string): Effect.Effect<number | undefined> =>
      Effect.sync(() => {
        try {
          return openSync(path, flags);
        } catch {
          return undefined;
        }
      });

    return {
      openLock: (path) => opened(path, 'a+'),
      openRead: (path) => opened(path, 'r'),
      tryExclusive: (fd) => Effect.sync(() => flock(fd, LOCK_EX | LOCK_NB)),
      tryShared: (fd) => Effect.sync(() => flock(fd, LOCK_SH | LOCK_NB)),
      record: (fd, text) =>
        Effect.sync(() => {
          ftruncateSync(fd, 0);
          writeSync(fd, text, 0);
        }),
      close: (fd) =>
        Effect.sync(() => {
          closeSync(fd);
        }),
      hold: (fd) =>
        Effect.sync(() => {
          held = fd;
        }),
      letGo: Effect.sync(() => {
        if (held === undefined) return;
        closeSync(held);
        held = undefined;
      }),
    };
  }

  static layer: Layer.Layer<Lock> = Layer.sync(Lock, () => Lock.make());
}
