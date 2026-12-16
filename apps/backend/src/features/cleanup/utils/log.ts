// The cleanup's history, cleanup.json in the watcher's folder (log.service.ts reads and writes it): the last runs and
// the last preview. The cleanup feature is the file's only writer.
import { CleanupLog, type CleanupRun } from '@agentlab/core/host';

export const LOG = 'cleanup.json';
export const RUNS_KEPT = 30;
const ITEMS_KEPT = 500;

// The log as the file's JSON has it; empty when it is missing or not a log.
export function parsed(raw: unknown): CleanupLog {
  const got = CleanupLog.safeParse(raw);
  return got.success ? got.data : { runs: [], preview: null };
}

// A real run joins the history (newest first); a dry one replaces the last preview.
export function withRun(log: CleanupLog, run: CleanupRun): CleanupLog {
  const kept = { ...run, items: run.items.slice(0, ITEMS_KEPT) };
  return run.dry ? { ...log, preview: kept } : { ...log, runs: [kept, ...log.runs].slice(0, RUNS_KEPT) };
}
