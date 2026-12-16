// The Cleanup screen.
import { shown, type Json, type View } from '@/features/display/index.ts';
import type { CleanupItem, CleanupRun } from '@agentlab/core/host';
import type { JobView } from '@agentlab/core/jobs';

const JANITOR_JOBS = new Set(['janitor', 'janitor-preview']);

// What the viewer may read of an item: another person's worktree is only "a worktree" (admins see status, not work).
function cleanupItem(v: View, i: CleanupItem): CleanupItem {
  if (i.kind !== 'worktree' || !i.agent || shown(v.ctx, `own.${i.agent}`)) return i;
  return { ...i, name: 'a worktree', why: i.why.replace(/; saved as \S+/, '; its work saved') };
}

function cleanupRun(v: View, r: CleanupRun): Json {
  const count = (o: CleanupItem['outcome']): number => r.items.filter((i) => i.outcome === o).length;
  return {
    ...r,
    items: r.items.map((i) => cleanupItem(v, i)),
    cleaned: count('cleaned'),
    skipped: count('skipped'),
    failed: count('failed'),
  };
}

// The step a cleanup's job last reported ({step: "Checking demo's processes…"}).
function stepOf(progress: JobView['progress']): string | null {
  const step = progress && typeof progress === 'object' ? progress['step'] : undefined;
  return typeof step === 'string' && step ? step : null;
}

// The Cleanup page: the janitor's schedule, the job under way (its state drives the page), its last failure, the
// preview and every run kept.
export async function cleanup(v: View): Promise<Json> {
  const snapshot = await v.services.host.snapshot();
  const [log, schedules] = await Promise.allSettled([
    v.services.host.api.cleanup({}),
    v.services.host.api.schedules({}),
  ]);
  const jobs = snapshot.jobs.filter((j) => JANITOR_JOBS.has(j.name)).sort((a, b) => b.createdAt - a.createdAt);
  // a delayed one is the schedule's next run, shown as `next`, not one waiting its turn
  const live = jobs.find((j) => ['waiting', 'active', 'retrying'].includes(j.state));
  const failed = jobs.find((j) => j.state === 'failed');
  const janitor =
    schedules.status === 'fulfilled' ? schedules.value.schedules.find((s) => s.name === 'janitor') : undefined;
  const runs = log.status === 'fulfilled' ? log.value.runs : [];
  const preview = log.status === 'fulfilled' ? log.value.preview : null;
  return {
    reported: snapshot.up && log.status === 'fulfilled',
    next: janitor?.next ?? null,
    pattern: janitor?.pattern ?? null,
    running: live
      ? {
          preview: live.name === 'janitor-preview',
          state: live.state === 'active' ? 'running' : 'queued',
          since: live.createdAt,
          step: live.state === 'active' ? stepOf(live.progress) : null, // what it is doing now, in words
        }
      : null,
    failed:
      failed && (!runs[0] || failed.createdAt > runs[0].at)
        ? { reason: failed.failedReason ?? '', at: failed.finishedAt }
        : null,
    // a preview older than the last run says nothing about now
    preview: preview && (!runs[0] || preview.at > runs[0].at) ? cleanupRun(v, preview) : null,
    runs: runs.map((r) => cleanupRun(v, r)),
  };
}

// The Cleanup page's buttons: a cleanup now, or a dry one that only says what it would do.
export async function cleanupNow(v: View, what: string): Promise<string> {
  const { host } = v.services;
  if (what === 'preview') {
    await host.call(() => host.api.cleanupPreview({}));
    return 'Looking; the preview shows here in a minute or two.';
  }
  await host.call(() => host.api.runNow({ name: 'janitor' }));
  return 'Cleanup started.';
}
