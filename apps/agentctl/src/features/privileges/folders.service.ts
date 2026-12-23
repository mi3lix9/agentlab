// A folder the caller names and root writes into (`disk remove --archive`, `host-agent setup --root`): through sudo, for
// a caller whose sudo is limited, it must be root's and closed to writes by others, as the launcher (cli/agentctl)
// demands of the config and the code.
import { Context, Effect, Layer } from 'effect';
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Failed, Util, type UtilApi } from '@/core/util.ts';
import { limitedSudo } from './utils/sudo.ts';

export interface PrivilegesFolders {
  // fails when root runs this for a limited sudo caller and `path` is one the caller could change; any other run (root
  // without sudo, a caller with full sudo) is let through
  readonly requireRootOnly: (what: string, path: string) => Effect.Effect<void, Failed>;
}

export class PrivilegesFoldersService extends Context.Service<PrivilegesFoldersService, PrivilegesFolders>()(
  'agentlab/privileges/PrivilegesFoldersService',
) {
  static make(util: UtilApi): PrivilegesFolders {
    // root's alone: owned by root, and written by no one else unless it is a folder with the sticky bit (/tmp); a link
    // counts when root made it
    const sound = (path: string): boolean => {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (st?.uid !== 0) return false;
      if (st.isSymbolicLink() || (st.mode & 0o022) === 0) return true;
      return st.isDirectory() && (st.mode & 0o1000) !== 0;
    };

    // the folder and every folder above it are sound
    const soundChain = (path: string): boolean => {
      for (let at = path; ; at = dirname(at)) {
        if (!sound(at)) return false;
        if (at === dirname(at)) return true;
      }
    };

    // the folder (or the nearest one above it that exists, for one not made yet), as written and with its links
    // followed, is root's alone all the way up
    const rootOnly = (path: string): boolean => {
      let at = resolve(path);
      while (!lstatSync(at, { throwIfNoEntry: false })) at = dirname(at);
      return soundChain(at) && soundChain(realpathSync(at));
    };

    return {
      requireRootOnly: (what, path) =>
        Effect.gen(function* checking() {
          if (!(yield* limitedSudo(util))) return;
          if (yield* Effect.sync(() => rootOnly(path))) return;
          return yield* new Failed(
            `${what} ${path} can be changed by someone other than root, and sudo runs agentctl as root for it: make ` +
              "it root's and closed to writes by others (and the folders above it), or give the user full sudo",
          );
        }),
    };
  }

  static layer: Layer.Layer<PrivilegesFoldersService, never, Util> = Layer.effect(
    PrivilegesFoldersService,
    Effect.gen(function* made() {
      return PrivilegesFoldersService.of(PrivilegesFoldersService.make(yield* Util));
    }),
  );
}
