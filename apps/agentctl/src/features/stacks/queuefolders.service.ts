// Every stack's queue folder on the host, made before its stack is deployed: Docker would otherwise create a missing
// bind mount as root, and a Valkey that runs as its own uid could not open its socket there.
import { Context, Effect, Layer } from 'effect';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import type { Cluster } from '@/core/config.ts';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { queueDir } from './utils/compose.ts';
import { queues } from './utils/render.ts';

export interface StacksQueueFolders {
  // a stack's queue folder: its socket and append-only files, owned by the uid its Valkey runs as, private to it (or to
  // its group, for a queue other stacks use)
  queueFolders(cfg: Cluster, plan: Plan): Effect.Effect<void, Failed | TimeoutExpired>;
}

export class StacksQueueFoldersService extends Context.Service<StacksQueueFoldersService, StacksQueueFolders>()(
  'agentlab/stacks/StacksQueueFoldersService',
) {
  static make(util: UtilApi): StacksQueueFolders {
    const made = (path: string, uid: number, gid: number, mode: number): Effect.Effect<boolean> =>
      Effect.sync(() => {
        try {
          const st = statSync(path);
          return st.isDirectory() && st.uid === uid && st.gid === gid && (st.mode & 0o777) === mode;
        } catch {
          return false;
        }
      });

    return {
      queueFolders: (cfg, plan) =>
        Effect.gen(function* folders() {
          for (const { name, uid, gid, mode } of queues(cfg)) {
            const path = queueDir(cfg, name);
            if (yield* made(path, uid, gid, mode)) continue;
            yield* plan.change(
              `create the ${name} queue's folder ${path}`,
              null,
              Effect.gen(function* creating() {
                yield* Effect.sync(() => {
                  mkdirSync(path, { recursive: true, mode });
                });
                yield* util.chown(path, uid, gid);
                yield* Effect.sync(() => {
                  chmodSync(path, mode);
                });
              }),
            );
          }
        }),
    };
  }

  static layer: Layer.Layer<StacksQueueFoldersService, never, Util> = Layer.effect(
    StacksQueueFoldersService,
    Effect.gen(function* made() {
      return StacksQueueFoldersService.of(StacksQueueFoldersService.make(yield* Util));
    }),
  );
}
