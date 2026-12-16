// What root's file access inside agent-controlled folders (folder.service.ts) says and checks: which parts of a path and
// which file names it takes, and what it tells when a link or a file is in the way.
import { Failed } from '@/core/util.ts';

// A part of an agent's files is a link or a file where agentctl needs a folder: that agent's step is skipped, not apply.
export class NotAFolder extends Failed {}

// The parts of `rel` below a folder; a part that climbs is refused.
export function pathParts(rel: string): string[] {
  const parts = rel.split('/').filter(Boolean);
  for (const part of parts) if (part === '.' || part === '..') throw new Error(`bad path part '${part}'`);
  return parts;
}

// A file name inside an opened folder: no path in it.
export function fileName(name: string): string {
  if (!name || name.includes('/')) throw new Error(`bad file name '${name}'`);
  return name;
}

// ENOTDIR (O_NOFOLLOW on a link, or a file) names the part in the way.
export function blocked(want: string, path: string, isLink: boolean): NotAFolder {
  const what = isLink ? 'a symlink' : 'a file, not a folder';
  return new NotAFolder(
    `${path} is ${what}, so agentctl won't make or change ${want} through it (root never follows links in an ` +
      `agent's files): remove or rename ${path}, then run agentctl apply again`,
  );
}

// ... or no part is in the way any more: it changed while agentctl walked it.
export function changed(want: string): NotAFolder {
  return new NotAFolder(`${want} changed while agentctl walked it (a part became a link or a file); run apply again`);
}

// Whether an error is the one a link or a file in the way gives.
export function isNotDirectory(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOTDIR' || code === 'ELOOP';
}
