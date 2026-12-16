// What the watcher's sensing loops (loop.service.ts) decide: how a failing check is said, and which part of the cluster
// the schedules follow.
import type { ClusterJson } from '@agentlab/platform/cluster';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import type { Host } from '@/core/host-context.ts';
import type { CheckFailed } from '@/core/errors.ts';

export const LOG_KEPT_MS = 7 * DAY_MS; // a finished job's log, once its job is gone from the queue

// One failing check never stops the others; its failure is on the hub's feed.
export const guarded = (host: Host, name: string, step: Effect.Effect<void, CheckFailed>): Effect.Effect<void> =>
  step.pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        host.events.record('watcher', `${name} check failed`, error.why, false);
      }),
    ),
  );

// The parts of the cluster the schedules follow.
export const scheduleKey = (cfg: ClusterJson): string => JSON.stringify([cfg.timezone, cfg.backups, cfg.updates]);
