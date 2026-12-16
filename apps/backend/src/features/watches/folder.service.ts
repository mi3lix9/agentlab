// The files a watch keeps in the agent's folders (the handover files its chats write, a connector's token file, the
// owner's public keys): read and written in one go, for the steps that run as plain code (utils/engine.ts).
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { Context, Effect, Layer } from 'effect';

export interface WatchFiles {
  // the folder, with its parents (private to the agent's user with a mode)
  make: (dir: string, mode?: number) => void;
  // the folder and all in it, gone
  clear: (dir: string) => void;
  // one file, gone
  remove: (file: string) => void;
  exists: (path: string) => boolean;
  // when the file changed, in epoch ms
  mtimeMs: (file: string) => number;
  // the file's text, '' when it cannot be read
  text: (file: string) => string;
}

export class WatchesFolderService extends Context.Service<WatchesFolderService, { readonly files: WatchFiles }>()(
  'agentlab/watches/WatchesFolderService',
  {
    make: Effect.sync(() => {
      const files: WatchFiles = {
        make: (dir, mode) => {
          mkdirSync(dir, { recursive: true, ...(mode !== undefined && { mode }) });
        },
        clear: (dir) => {
          rmSync(dir, { recursive: true, force: true });
        },
        remove: (file) => {
          rmSync(file, { force: true });
        },
        exists: (path) => existsSync(path),
        mtimeMs: (file) => statSync(file).mtimeMs,
        text: (file) => {
          try {
            return readFileSync(file, 'utf8');
          } catch {
            return '';
          }
        },
      };
      return { files };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
