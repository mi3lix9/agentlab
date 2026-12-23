// The host's repeating work as job schedulers (in the cluster's time zone), in place of the janitor, backup and update
// timers: the hub sees when each runs next, each run's log and failure, and can run one now. A run missed while the
// host was down runs once when it is back.
import type { ClusterJson } from '@agentlab/platform/cluster';
import { SCHEDULES } from '@agentlab/core/host';
import { add, schedulePaused, type JobDef } from '@agentlab/platform/queue';
import type { Queue } from 'bullmq';
import type { JobRef } from '@/core/host-context.ts';
import { backupJob, CHORES, depsJob, HOST, janitorJob, janitorPreviewJob, updateJob } from './defs.ts';
import type { Queues } from './enqueue.ts';

export type ScheduleName = (typeof SCHEDULES)[number];

export const JANITOR_CRON = '30 4,16 * * *'; // twice a day
export const DEPS_CRON = '15 5 * * *';

// "HH:MM" -> "M H * * *"; undefined for anything else.
export function daily(time: string): string | undefined {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) return undefined;
  const [h, min] = [Number(m[1]), Number(m[2])];
  return h < 24 && min < 60 ? `${min} ${h} * * *` : undefined;
}

interface Plan {
  queue: typeof HOST | typeof CHORES;
  def: JobDef;
  pattern: string | undefined; // undefined: off
  data: object;
}

// What the cluster says each schedule is.
export function plans(cfg: ClusterJson): Record<ScheduleName, Plan> {
  return {
    janitor: { queue: CHORES, def: janitorJob, pattern: JANITOR_CRON, data: { why: 'scheduled' } },
    backup: {
      queue: HOST,
      def: backupJob,
      pattern: cfg.backups.enabled ? daily(cfg.backups.time) : undefined,
      data: {},
    },
    update: {
      queue: HOST,
      def: updateJob,
      pattern: cfg.updates.agentlab === 'daily' ? daily(cfg.updates.time) : undefined,
      data: {},
    },
    'deps-upgrade': {
      queue: CHORES,
      def: depsJob,
      pattern: cfg.updates.deps === 'daily' ? DEPS_CRON : undefined,
      data: {},
    },
  };
}

// Brings the queues' schedulers in line with the cluster (run at start and whenever cluster.json changes); one a person
// paused from the hub stays paused.
export async function syncSchedules(queues: Queues, cfg: ClusterJson): Promise<void> {
  for (const [name, plan] of Object.entries(plans(cfg))) {
    const queue: Queue = queues[plan.queue];
    if (await schedulePaused(queue, name)) continue;
    if (!plan.pattern) {
      await queue.removeJobScheduler(name);
      continue;
    }
    await queue.upsertJobScheduler(
      name,
      { pattern: plan.pattern, tz: cfg.timezone || 'UTC' },
      { name: plan.def.name, data: plan.data, opts: plan.def.options },
    );
  }
}

export async function listSchedules(
  queues: Queues,
  cfg: ClusterJson,
): Promise<{ name: ScheduleName; pattern: string; next: number | null }[]> {
  const out: { name: ScheduleName; pattern: string; next: number | null }[] = [];
  for (const name of SCHEDULES) {
    const plan = plans(cfg)[name];
    if (!plan.pattern) continue;
    const found = await queues[plan.queue].getJobScheduler(name);
    out.push({ name, pattern: plan.pattern, next: found?.next ?? null });
  }
  return out;
}

// One run of a schedule's job now (deduplicated while one waits or runs).
export async function runNow(queues: Queues, cfg: ClusterJson, name: ScheduleName): Promise<JobRef> {
  const plan = plans(cfg)[name];
  const job = await add(queues[plan.queue], plan.def, name === 'janitor' ? { why: 'from the hub' } : plan.data, {
    deduplication: { id: name },
  });
  return { queue: plan.queue, id: job?.id ?? '' };
}

// A dry cleanup now (deduplicated while one waits or runs).
export async function previewCleanup(queues: Queues): Promise<JobRef> {
  const job = await add(queues[CHORES], janitorPreviewJob, {}, { deduplication: { id: janitorPreviewJob.name } });
  return { queue: CHORES, id: job?.id ?? '' };
}
