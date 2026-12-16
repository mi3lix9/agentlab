// What the running instance says about itself (running.json) and its log, both in the config folder: how `status`,
// `stop` and a starting CLI learn about the background process.
import { appendLineEffect, readJson, trimLinesEffect, writeJsonAtomicEffect } from '@agentlab/platform/files';
import { rm } from '@agentlab/platform/files/fs';
import type { FsError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer } from 'effect';
import { existsSync, readFileSync } from 'node:fs';
import { configDir, logFile, stateFile } from './utils/paths.ts';
import { RunningSchema, type Running } from './utils/running.ts';

const KEEP = 2000;

export class RunningStore extends Context.Service<
  RunningStore,
  {
    // a half-written or old file reads as nothing running
    readonly read: (dir?: string) => Effect.Effect<Running | undefined>;
    readonly write: (running: Running, dir?: string) => Effect.Effect<void, FsError>;
    // takes the file away when it is this process's (or `pid`'s)
    readonly clear: (dir?: string, pid?: number) => Effect.Effect<void, FsError>;
    readonly alive: (pid: number) => Effect.Effect<boolean>;
    // the instance running now, if one is: its file names a process that is still there
    readonly current: (dir?: string) => Effect.Effect<Running | undefined>;
    // The log is rotated by keeping its last lines: checked on the first line and every 200th after.
    readonly log: (line: string, dir?: string) => Effect.Effect<void, FsError>;
    readonly lastLines: (count: number, dir?: string) => Effect.Effect<string[]>;
  }
>()('agentlab/local/RunningStore', {
  make: Effect.sync(() => {
    let written = 0;

    const read = (dir = configDir()): Effect.Effect<Running | undefined> =>
      Effect.sync(() => {
        try {
          return readJson(stateFile(dir), RunningSchema);
        } catch {
          return undefined;
        }
      });

    const alive = (pid: number): Effect.Effect<boolean> =>
      Effect.sync(() => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'EPERM';
        }
      });

    const current = (dir = configDir()): Effect.Effect<Running | undefined> =>
      Effect.gen(function* reading() {
        const running = yield* read(dir);
        return running && (yield* alive(running.pid)) ? running : undefined;
      });

    return {
      read,
      alive,
      current,
      write: (running, dir = configDir()) => writeJsonAtomicEffect(stateFile(dir), running, { mode: 0o600 }),
      clear: (dir = configDir(), pid = process.pid) =>
        Effect.gen(function* clearing() {
          if ((yield* read(dir))?.pid === pid) yield* rm(stateFile(dir), { force: true });
        }),
      log: (line, dir = configDir()) =>
        Effect.gen(function* logging() {
          if (!existsSync(dir)) return;
          const file = logFile(dir);
          yield* appendLineEffect(file, `${new Date().toISOString()} ${line}`);
          if (written++ % 200 === 0) yield* trimLinesEffect(file, KEEP, KEEP * 2);
        }),
      lastLines: (count, dir = configDir()) =>
        Effect.sync(() => {
          try {
            return readFileSync(logFile(dir), 'utf8').split('\n').filter(Boolean).slice(-count);
          } catch {
            return [];
          }
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
