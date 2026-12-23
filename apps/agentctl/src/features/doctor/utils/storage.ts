// What the storage checks work out from numbers and names: budget lines, backup days.
import { gb, type Budget, type Level } from '@agentlab/core/storage';
import { FREE_SPACE } from './constants.ts';

// The budget's parts in the pool (or outside it), largest first: 'logs 2.0 GB, docker 1.0 GB'.
export function listedParts(b: Budget, inPool: boolean): string {
  return (
    b.parts
      .filter((p) => p.inPool === inPool && p.bytes > 0)
      .toSorted((x, y) => y.bytes - x.bytes)
      .map((p) => `${p.label.toLowerCase()} ${gb(p.bytes)}`)
      .join(', ') || 'nothing'
  );
}

export function failing(level: Level): 'error' | 'warning' {
  return level === 'block' ? 'error' : 'warning';
}

export function budgetFix(level: Level): string {
  return level === 'block' ? `new builds and heavy jobs are refused: ${FREE_SPACE}` : FREE_SPACE;
}

// The newest backup set's day among a folder's names (YYYY-MM-DD, or YYYY-MM-DD.tar.age when encrypted), or undefined.
export function newestDay(names: string[]): string | undefined {
  return names
    .filter((n) => /^\d{4}-\d\d-\d\d(\.tar\.age)?$/.test(n))
    .map((n) => n.slice(0, 10))
    .sort()
    .at(-1);
}

// How many days old a backup day is at `today`; Infinity when there is none.
export function daysOld(newest: string | undefined, today: Date): number {
  return newest ? (today.getTime() - Date.parse(`${newest}T00:00:00Z`)) / 86_400_000 : Infinity;
}
