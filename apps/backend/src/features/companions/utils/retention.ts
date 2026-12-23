// The retention pass, once a day: the history setting (sent messages and logged activity older than the owner's retention
// go, none by default) and the outbox files of finished work (kept the `outbox_keep` days, a week by default).
import { bytesText } from '@agentlab/core/size-rules';
import { DAY_MS } from '@agentlab/platform/utils/time';
import { COMP, config, log } from '@/core/companion-config.ts';
import { useService } from '@/core/companion-runtime.ts';
import { OutboxService } from '@/features/outbox/index.ts';

// Deletes what is past the retention (nothing when it is forever); returns how many rows went.
export function pruneHistory(now = Date.now()): number {
  const days = config.retentionDays();
  if (!days) return 0;
  const removed = COMP.prune(now - days * DAY_MS);
  if (removed) log.info(`history: removed ${removed} rows older than ${days} days`);
  return removed;
}

// Deletes the outbox folder of each finished task or review, and each one no task names, that nothing changed in for the
// owner's days; a running task's stays. Returns how many folders went.
export function pruneOutbox(now = Date.now()): number {
  const days = config.outboxKeepDays();
  const running = COMP.runningOutboxes();
  const { removed, bytes, failed } = useService(OutboxService, (s) => s.sweep(running, now - days * DAY_MS));
  if (removed) log.info(`outbox: removed ${removed} folders (${bytesText(bytes)}) unchanged for ${days} days or more`);
  if (failed.length) log.warn(`outbox: could not remove ${failed.join(', ')}`);
  return removed;
}

// Both, as the daily step runs them; returns how many rows and folders went.
export function retain(now = Date.now()): number {
  return pruneHistory(now) + pruneOutbox(now);
}
