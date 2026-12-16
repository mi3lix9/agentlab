// What the dependency job left for the hub to show: the updates held back, and its last run.
import { DepsRun, type HeldUpdate } from '@agentlab/core/host';
import { firstError, Holds, type Hold } from '@agentlab/platform/releases';

// The updates held back on the running release, newest first, each with its first error in a sentence and its log:
// the dependency job's (`live`, held.json's holds that still count, tried again at its next run, `retryAt`) and agentctl
// update's rollbacks (`rolledRaw`, rolled-back.json) while the release's pin (`pins`) still names that version.
export function heldUpdates(
  live: Record<string, Hold>,
  rolledRaw: unknown,
  pins: ReadonlyMap<string, string>,
  retryAt: number | null = null,
): HeldUpdate[] {
  const out: HeldUpdate[] = [];
  const rolled = Holds.safeParse(rolledRaw ?? {});
  const rolledBackNow: Record<string, Hold> = rolled.success
    ? Object.fromEntries(Object.entries(rolled.data).filter(([name, h]) => pins.get(name) === h.version))
    : {};
  const sources: [Record<string, Hold>, boolean][] = [
    [live, false],
    [rolledBackNow, true],
  ];
  for (const [holds, rolledBack] of sources) {
    for (const [name, h] of Object.entries(holds)) {
      out.push({
        name,
        version: h.version,
        check: h.check,
        at: h.at,
        rolledBack,
        error: firstError(h.check, h.log),
        log: h.log,
        retryAt: rolledBack ? null : retryAt,
      });
    }
  }
  return out.sort((a, b) => b.at - a.at);
}

// The dependency job's last run from its status.json's content, or null before the first (or one written before runs
// said this).
export function depsRun(raw: unknown): DepsRun | null {
  const parsed = DepsRun.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
