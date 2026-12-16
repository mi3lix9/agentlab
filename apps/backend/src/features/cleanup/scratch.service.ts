// The cleanup of Claude Code's per-session scratch (utils/scratch.ts has the rules): the host agent's in the host's /tmp
// and each agent's in its own /tmp, reached through its init's /proc root and opened without following links.
import { tmpdir } from 'node:os';
import type { CleanupItem } from '@agentlab/core/host';
import { WARN_AT, type Disk } from '@agentlab/core/storage';
import { diskAt } from '@agentlab/platform/storage/measure';
import { DAY_MS, HOUR_MS } from '@agentlab/platform/utils/time';
import { Context, Effect, Layer } from 'effect';
import { HostContext, type Host } from '@/core/host-context.ts';
import { CleanupProcsService, type CleanupProcs } from './procs.service.ts';
import { BUILD_CACHE_HOURS, BUILD_CACHE_MIN_BYTES, CLAUDE_TMP, SCRATCHPAD, SESSION_DAYS } from './utils/scratch.ts';
import { inside } from './utils/walk.ts';
import { CleanupWalkService, type Walk } from './walk.service.ts';

// A /tmp to look through: where it is now (`dir`), what the processes using it call it, who it belongs to ('' = the host's)
// and the working folders of the live processes in it.
export interface ScratchPlace {
  dir: string;
  logical: string;
  agent: string;
  live: readonly string[];
}

export interface CleanupScratch {
  // The place's session folders untouched SESSION_DAYS removed; while its disk is above WARN_AT %, also its big
  // folders in scratch untouched BUILD_CACHE_HOURS. A session with a process running in it stays. `dry` only lists.
  readonly sweep: (place: ScratchPlace, dry: boolean, now?: number) => Effect.Effect<CleanupItem[]>;
  readonly host: (dry: boolean, now?: number, dir?: string) => Effect.Effect<CleanupItem[]>;
  readonly agent: (agent: string, cid: string, dry: boolean, now?: number) => Effect.Effect<CleanupItem[]>;
}

export class CleanupScratchService extends Context.Service<CleanupScratchService, CleanupScratch>()(
  'agentlab/cleanup/CleanupScratchService',
) {
  static make(
    host: Host,
    procs: CleanupProcs,
    walk: Walk = CleanupWalkService.make(),
    usage: (path: string) => Disk | null = diskAt,
    rootOf: (init: number) => string = (init) => `/proc/${init}/root/tmp`,
  ): CleanupScratch {
    const sweep: CleanupScratch['sweep'] = (place, dry, now = Date.now()) =>
      Effect.sync(() => {
        const sessions = { n: 0, bytes: 0 };
        const caches = { n: 0, bytes: 0 };
        let busy = 0;
        const full = (usage(place.dir)?.level ?? 'ok') !== 'ok';
        using tmp = walk.open(place.dir, '');
        if (!tmp) return [];
        for (const user of tmp.entries()) {
          if (!user.dir || !CLAUDE_TMP.test(user.name)) continue;
          using uid = walk.open(tmp, user.name);
          if (!uid) continue;
          for (const proj of uid.entries()) {
            if (!proj.dir) continue;
            using project = walk.open(uid, proj.name);
            if (!project) continue;
            for (const sess of project.entries()) {
              if (!sess.dir) continue;
              const rel = `${user.name}/${proj.name}/${sess.name}`;
              if (place.live.some((cwd) => inside(`${place.logical}/${rel}`, cwd))) {
                busy++;
                continue;
              }
              using session = walk.open(project, sess.name);
              if (!session) continue;
              if (now - walk.newestIn(session) >= SESSION_DAYS * DAY_MS) {
                sessions.bytes += walk.size(`${place.dir}/${rel}`);
                sessions.n++;
                if (!dry) walk.removeTree(project, sess.name);
                continue;
              }
              if (!full) continue;
              using pad = walk.open(session, SCRATCHPAD);
              if (!pad) continue;
              for (const sub of pad.entries()) {
                if (!sub.dir) continue;
                using folder = walk.open(pad, sub.name);
                if (!folder || now - walk.newestIn(folder) < BUILD_CACHE_HOURS * HOUR_MS) continue;
                const bytes = walk.size(`${place.dir}/${rel}/${SCRATCHPAD}/${sub.name}`);
                if (bytes < BUILD_CACHE_MIN_BYTES) continue;
                caches.bytes += bytes;
                caches.n++;
                if (!dry) walk.removeTree(pad, sub.name);
              }
            }
          }
        }
        const item = (name: string, outcome: CleanupItem['outcome'], why: string, bytes = 0): CleanupItem => ({
          kind: 'files',
          agent: place.agent,
          name,
          outcome,
          why,
          bytes,
        });
        const items: CleanupItem[] = [];
        if (sessions.n)
          items.push(
            item(
              `${sessions.n} scratch folders of finished sessions`,
              'cleaned',
              `untouched ${SESSION_DAYS} days`,
              sessions.bytes,
            ),
          );
        if (caches.n) {
          const why = `untouched ${BUILD_CACHE_HOURS} h while the disk is above ${WARN_AT} %`;
          items.push(item(`${caches.n} big folders in session scratch`, 'cleaned', why, caches.bytes));
        }
        if (busy) items.push(item(`${busy} scratch folders in use`, 'skipped', 'a process is running in them'));
        return items;
      });

    const live = (init: number): Effect.Effect<string[]> =>
      Effect.map(procs.readProcs(init), (all) => all.map((p) => p.cwd).filter(Boolean));

    return {
      sweep,
      host: (dry, now, dir = tmpdir()) =>
        Effect.gen(function* tidying() {
          const agent = host.cluster().host_agent?.id ?? '';
          return yield* sweep({ dir, logical: dir, agent, live: yield* live(1) }, dry, now);
        }),
      agent: (agent, cid, dry, now) =>
        Effect.gen(function* tidying() {
          const { code, out } = yield* Effect.promise(() =>
            host.run(['docker', 'inspect', '-f', '{{.State.Pid}}', cid]),
          );
          const init = Number(out.trim());
          if (code !== 0 || !Number.isInteger(init) || init <= 0) return [];
          return yield* sweep({ dir: rootOf(init), logical: '/tmp', agent, live: yield* live(init) }, dry, now);
        }),
    };
  }

  static readonly layer: Layer.Layer<
    CleanupScratchService,
    never,
    HostContext | CleanupProcsService | CleanupWalkService
  > = Layer.effect(
    CleanupScratchService,
    Effect.gen(function* make() {
      return CleanupScratchService.of(
        CleanupScratchService.make(yield* HostContext, yield* CleanupProcsService, yield* CleanupWalkService),
      );
    }),
  );
}
