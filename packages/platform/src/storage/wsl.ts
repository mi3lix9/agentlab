// On WSL: a cleanup that freed a lot asks agentlab's Windows boot task (host/wsl/boot.ps1) to compact the distro's
// disk at [wsl] compact_time, so Windows gets the space back. Trim before asking, so the freed blocks are reclaimable.
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { Effect } from 'effect';
import * as fs from '../files/fs.ts';
import { edge } from '../io/edge.ts';

export const COMPACT_REQUEST = '/mnt/c/ProgramData/agentlab/compact.request'; // C:\ProgramData\agentlab from WSL
export const COMPACT_AFTER = 10 * 2 ** 30; // a cleanup that frees this much asks for a compaction

export function onWsl(): boolean {
  try {
    return readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
  } catch {
    return false;
  }
}

// The request's one line: "<UTC time> <what> freed <n> GiB" (boot.ps1 logs it as the compaction's reason).
export function compactRequest(freed: number, what: string, at = new Date()): string {
  return `${at.toISOString()} ${what} freed ${(freed / 2 ** 30).toFixed(1)} GiB\n`;
}

// Writes the request when `freed` is at least COMPACT_AFTER on a WSL host; -> whether it did. Off WSL it does nothing.
export function writeCompactRequest(freed: number, what: string, path = COMPACT_REQUEST, wsl = onWsl()): boolean {
  if (!wsl || freed < COMPACT_AFTER) return false;
  edge.sync(
    fs.mkdir(dirname(path), { recursive: true }).pipe(Effect.andThen(fs.writeFile(path, compactRequest(freed, what)))),
  );
  return true;
}
