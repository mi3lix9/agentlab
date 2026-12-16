// What the agent's end reads about its own surroundings: which repository the command runs in, how much memory this
// agent's cgroup has left, and how much a process and its children use.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Context, Effect, Layer } from 'effect';
import { parseStat } from '@/core/utils/proc-stat.ts';
import { MB, roomOf } from './utils/throttle-run.ts';

interface Proc {
  // The repository the command runs in (its folder's name), or the folder itself.
  readonly project: (cwd: string) => Effect.Effect<string>;
  // Memory left under this agent's own limit (file cache counts as free); as good as unlimited when unknown.
  readonly ownRoomMb: (cgroup: string) => Effect.Effect<number>;
  // The resident memory of a process and everything under it, in MB.
  readonly treeRssMb: (root: number, proc?: string) => Effect.Effect<number>;
}

export class ThrottleProcService extends Context.Service<ThrottleProcService, Proc>()(
  'agentlab/throttle/ThrottleProcService',
) {
  static make(): Proc {
    return {
      project: (cwd) =>
        Effect.sync(() => {
          let d = cwd;
          while (d !== '/' && d !== dirname(d)) {
            if (existsSync(join(d, '.git'))) return basename(d);
            d = dirname(d);
          }
          return basename(cwd);
        }),
      ownRoomMb: (cgroup) =>
        Effect.sync(() => {
          try {
            return roomOf(
              readFileSync(join(cgroup, 'memory.max'), 'utf8'),
              readFileSync(join(cgroup, 'memory.current'), 'utf8'),
              readFileSync(join(cgroup, 'memory.stat'), 'utf8'),
            );
          } catch {
            return 1e6;
          }
        }),
      treeRssMb: (root, proc = '/proc') =>
        Effect.sync(() => {
          const children = new Map<number, number[]>();
          const rss = new Map<number, number>();
          for (const name of readdirSync(proc)) {
            if (!/^\d+$/.test(name)) continue;
            try {
              const { parent, rssPages } = parseStat(readFileSync(join(proc, name, 'stat'), 'utf8'));
              children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
              rss.set(Number(name), rssPages * 4096);
            } catch {
              continue; // gone meanwhile
            }
          }
          let total = 0;
          const todo = [root];
          for (let pid = todo.pop(); pid !== undefined; pid = todo.pop()) {
            total += rss.get(pid) ?? 0;
            todo.push(...(children.get(pid) ?? []));
          }
          return Math.floor(total / MB);
        }),
    };
  }

  static readonly layer: Layer.Layer<ThrottleProcService> = Layer.sync(ThrottleProcService, () =>
    ThrottleProcService.of(ThrottleProcService.make()),
  );
}
