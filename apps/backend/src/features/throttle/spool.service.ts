// The agents' spool folders on disk: the shim's own end of one (the agent's folder, written whole or not at all), the
// broker's way into each agent's (through SafeFolder: the folder is the agent's), and which agents have one.
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ClusterJson } from '@agentlab/platform/cluster';
import { writeFileAtomic, writeJsonAtomic } from '@agentlab/platform/files';
import { rm } from '@agentlab/platform/files/fs';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { edge } from '@agentlab/platform/io/edge';
import { SPOOL_DIR } from '@agentlab/platform/requests/spool';
import { Context, Effect, Layer } from 'effect';
import { HISTORY_FILE, HISTORY_KEEP, HISTORY_MAX_BYTES, type JobRecord } from './utils/history.ts';
import { homes } from './utils/homes.ts';
import type { SpoolDir } from './utils/spool.ts';

interface Spool {
  // The shim's end: the agent's own folder at `path`.
  readonly plainDir: (path: string) => SpoolDir;
  // {agent id: home} of the agents whose home exists.
  readonly present: (cfg: Pick<ClusterJson, 'agents'>) => Effect.Effect<Map<string, string>>;
  // `work` on the agent's spool, opened through SafeFolder and closed after.
  readonly inSpool: <T>(home: string, work: (dir: SpoolDir) => T) => Effect.Effect<T>;
  // The shim's end: one more line in the history at `path`, trimmed to the newest once too big.
  readonly record: (path: string, entry: JobRecord) => Effect.Effect<void>;
}

export class ThrottleSpoolService extends Context.Service<ThrottleSpoolService, Spool>()(
  'agentlab/throttle/ThrottleSpoolService',
) {
  static make(): Spool {
    return {
      plainDir: (path) => {
        const at = (name: string): string => join(path, name);
        const read = (name: string): string | undefined => {
          try {
            return readFileSync(at(name), 'utf8');
          } catch {
            return undefined;
          }
        };
        return {
          read,
          readJson: (name) => {
            try {
              return JSON.parse(read(name) ?? '') as unknown;
            } catch {
              return undefined;
            }
          },
          writeJsonFile: (name, value) => {
            writeJsonAtomic(at(name), value);
          },
          names: (suffix) => {
            try {
              return readdirSync(path)
                .filter((n) => n.endsWith(suffix))
                .sort();
            } catch {
              return [];
            }
          },
          mtimeMs: (name) => {
            try {
              return statSync(at(name)).mtimeMs;
            } catch {
              return 0;
            }
          },
          exists: (name) => existsSync(at(name)),
          remove: (name) => {
            edge.sync(rm(at(name), { force: true }));
          },
        };
      },
      present: (cfg) => Effect.sync(() => new Map([...homes(cfg)].filter(([, home]) => existsSync(home)))),
      inSpool: (home, work) =>
        Effect.sync(() => {
          using folder = new SafeFolder(home, SPOOL_DIR, { create: true });
          return work(folder);
        }),
      record: (path, entry) =>
        Effect.sync(() => {
          const file = join(path, HISTORY_FILE);
          appendFileSync(file, `${JSON.stringify(entry)}\n`);
          if (statSync(file).size <= HISTORY_MAX_BYTES) return;
          const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
          writeFileAtomic(file, `${lines.slice(-HISTORY_KEEP).join('\n')}\n`);
        }),
    };
  }

  static readonly layer: Layer.Layer<ThrottleSpoolService> = Layer.sync(ThrottleSpoolService, () =>
    ThrottleSpoolService.of(ThrottleSpoolService.make()),
  );
}
