// The watcher's folder (<data>/hub/watch): JSON snapshots the host API serves to the hub. Times in these files are
// epoch ms, except usage.json, autoheal.jsonl, peek/ and convert-*.json, which agentctl reads or writes and which keep
// epoch seconds (the storage and alerts features convert at their edge). `WatchFolder` is
// the service; `watchStore` is the folder as the code that is not on Effect yet holds it.
import { writeFileAtomicEffect } from '@agentlab/platform/files';
import { mkdir } from '@agentlab/platform/files/fs';
import { edge } from '@agentlab/platform/io/edge';
import type { FsError } from '@agentlab/platform/io/errors';
import { Context, Effect, Layer } from 'effect';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface WatchFolderApi {
  readonly dir: string;
  path(...parts: string[]): string;
  // a file's JSON, or undefined when it is missing or unreadable (callers check its shape)
  load(name: string): Effect.Effect<unknown>;
  dump(name: string, data: unknown): Effect.Effect<void, FsError>;
}

// The folder as plain code holds it.
export interface WatchStore {
  readonly dir: string;
  path(...parts: string[]): string;
  load(name: string): unknown;
  dump(name: string, data: unknown): void;
}

const loadJson = (file: string): unknown => {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
};

export class WatchFolder extends Context.Service<WatchFolder, WatchFolderApi>()('agentlab/WatchFolder') {
  static make(dir: string): WatchFolderApi {
    const path = (...parts: string[]): string => join(dir, ...parts);
    return {
      dir,
      path,
      load: (name) => Effect.sync(() => loadJson(path(name))),
      dump: (name, data) =>
        Effect.andThen(mkdir(dir, { recursive: true }), writeFileAtomicEffect(path(name), JSON.stringify(data))),
    };
  }

  static layer(dir: string): Layer.Layer<WatchFolder> {
    return Layer.sync(WatchFolder, () => WatchFolder.make(dir));
  }
}

export function watchStore(dir: string): WatchStore {
  const folder = WatchFolder.make(dir);
  return {
    dir,
    path: (...parts) => folder.path(...parts),
    load: (name) => loadJson(folder.path(name)),
    dump: (name, data) => {
      edge.sync(folder.dump(name, data));
    },
  };
}
