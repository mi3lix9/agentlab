// What each heavy job cost in waiting: one JSON line per finished job in the agent's own spool (history.jsonl, written
// by spool.service.ts), so anyone can tell whether the throttle is what makes builds and reviews slow.
import type { HoldReason } from '@agentlab/platform/requests/spool';

export const HISTORY_FILE = 'history.jsonl';
export const HISTORY_KEEP = 500; // lines kept when trimming
export const HISTORY_MAX_BYTES = 200_000; // trimmed once past this

export interface JobRecord {
  asked: string; // ISO time
  tool: string;
  command: string;
  waited_ms: number;
  ran_ms: number;
  held_by: HoldReason | null; // the reason that held it longest
  forced: boolean; // ran because the max wait passed
}

// The waiting of one job, added up by reason.
export interface Waits {
  readonly held: Map<HoldReason, number>; // ms
  forced: boolean;
}

export const noWaits = (): Waits => ({ held: new Map(), forced: false });

export const addWait = (waits: Waits, reason: HoldReason | undefined, ms: number): void => {
  if (reason) waits.held.set(reason, (waits.held.get(reason) ?? 0) + ms);
};

export const longestHold = (waits: Waits): HoldReason | null =>
  [...waits.held].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

const WORD = /^[a-z][a-z0-9:_-]{0,23}$/; // a subcommand or script name, not a path, value or token

// The tool and the plain words right after it: never a flag or what follows one, which may hold a secret.
export function shortCommand(tool: string, args: readonly string[]): string {
  const end = args.findIndex((a) => !WORD.test(a));
  return [tool, ...args.slice(0, end === -1 ? args.length : end).slice(0, 2)].join(' ');
}
