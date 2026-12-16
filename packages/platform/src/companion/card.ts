// What a task's card shows that its row holds as the record's facts, worked out the one way the companion and the hub both
// use: a card has no column of its own for them.
import type { Phase } from '@agentlab/core/companion-model';

// A case's closing line as a card says it: without its emoji shortcodes.
export function closedLine(closed: string | null | undefined): string {
  return (closed ?? '').replace(/:[a-z_]+:\s*/g, '');
}

// The title a card shows: the case's own once written, else the ask's start.
export function cardTitle(row: { headline: string | null; title: string }): string {
  return row.headline || row.title;
}

// How a card says it went: what it stores of it, else the closing line.
export function cardOutcome(row: { outcome: string; closed: string | null }): string {
  return row.outcome || closedLine(row.closed);
}

// When a card says a pause ends: only while the task shows as paused.
export function cardResumesAt(row: { phase: Phase | ''; resumesAtMs: number | null }): number | null {
  return row.phase === 'paused' ? row.resumesAtMs : null;
}
