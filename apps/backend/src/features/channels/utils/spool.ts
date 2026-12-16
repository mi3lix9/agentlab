// A companion's spool folder, which the companion controls: the pure part of reading and writing it (spool.service.ts
// does the handles).
import { relative, resolve, sep } from 'node:path';

// The service's own copies of what goes to and comes from a transport: in the spool, which no companion mounts, beside
// the companions' folders (a companion's name can't be this).
export const STAGING = '.staging';
export const STAGING_KEPT_MS = 60 * 60_000; // older than this, a copy is left over from a send or read cut short

// `path`'s parts under `root`, or null when it leaves it.
export function partsOf(root: string, path: string): string[] | null {
  const full = resolve(root, path);
  if (full === root) return [];
  return full.startsWith(root + sep) ? relative(root, full).split(sep) : null;
}

export function errorCode(error: unknown): string {
  return (error as NodeJS.ErrnoException).code ?? '';
}
