// A secret file installed for an agent: its own, 0600, replaced whole. Inside an agent's home (a folder the agent
// controls) it is written through SafeFolder, so a link the agent planted on the way never sends root's write elsewhere.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { Context, Effect, Layer } from 'effect';
import { whyOf } from '@/core/errors.ts';
import { AGENT_UID } from '@/core/utils/host-settings.ts';
import { SecretApplyFailed } from './errors.ts';

export class SecretsInstallService extends Context.Service<
  SecretsInstallService,
  {
    readonly install: (from: string, dst: string, homes: readonly string[]) => Effect.Effect<void, SecretApplyFailed>;
    readonly present: (path: string) => Effect.Effect<boolean>;
    // the real path of each agent's home that exists
    readonly agentHomes: (agents: readonly { path: string }[]) => Effect.Effect<string[]>;
    // the path with every link resolved, as far as it exists (a file not installed yet: its folder's real path)
    readonly realish: (path: string) => Effect.Effect<string>;
  }
>()('agentlab/secrets/SecretsInstallService', {
  make: Effect.sync(() => ({
    install: (from: string, dst: string, homes: readonly string[]) =>
      Effect.try({
        try: () => {
          const data = readFileSync(from);
          const home = homes.find((h) => dst.startsWith(`${h}/`));
          if (home === undefined) {
            writeFileAtomic(dst, data, { mode: 0o600, owner: { uid: AGENT_UID, gid: AGENT_UID } });
            return;
          }
          using folder = new SafeFolder(home, relative(home, dirname(dst)));
          folder.write(basename(dst), data, { mode: 0o600, uid: AGENT_UID });
        },
        catch: (cause) => new SecretApplyFailed({ why: whyOf(cause) }),
      }),
    present: (path: string) => Effect.sync(() => existsSync(path)),
    agentHomes: (agents: readonly { path: string }[]) =>
      Effect.sync(() =>
        agents.flatMap((a) => {
          try {
            return [realpathSync(`${a.path}/home`)];
          } catch {
            return [];
          }
        }),
      ),
    realish: (path: string) =>
      Effect.sync(() => {
        try {
          return realpathSync(path);
        } catch {
          try {
            return join(realpathSync(dirname(path)), basename(path));
          } catch {
            return path;
          }
        }
      }),
  })),
}) {
  static readonly layer: Layer.Layer<SecretsInstallService> = Layer.effect(this, this.make);
}
