// The disk images in <data>/disks, each with whom it serves: `agentctl disk list | peek | remove`. An image no
// configured person's agents use is left alone until someone acts: agentlab never deletes a disk by itself.
import { gigabytes } from '@agentlab/core/size-rules';
import { relative, resolve } from 'node:path';
import { person, type Cluster } from '@/core/config.ts';

export const ARCHIVE = 'archive'; // <data>/archive: where "archive instead" moves an image
export const PEEK_DEPTH = 2;

export interface Image {
  person: string; // its name: the owner's slug
  path: string;
  real: number; // bytes it takes on the host's disk (an image is sparse: `ls` shows its full size)
  size: number; // its apparent size: what the disk inside it can hold
  changed: number; // last written
  agents: string[]; // the configured agents on it; [] = not used by any agent
}

export interface Folder {
  path: string;
  bytes: number;
}

export interface Peek {
  person: string;
  at: number;
  fs: string;
  folders: Folder[]; // the largest first
}

// The agents each <person>.img serves: [] for an image no configured agent uses. In per-person storage the person's
// agents; in a shared pool the one pool image serves every agent.
export function agentsOn(cfg: Cluster, name: string, path: string): string[] {
  if (cfg.storage.mode === 'per-person') return cfg.agents.filter((a) => person(a.owner) === name).map((a) => a.id);
  return path === resolve(cfg.storage.pool_image || '.') ? cfg.agents.map((a) => a.id) : [];
}

export function removeCommand(name: string): string {
  return `sudo agentctl disk remove ${name}`;
}

export function gib(n: number): string {
  return `${gigabytes(n, 1)} GiB`;
}

export function day(t: number): string {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// The line `agentctl disk list` prints for an image.
export function showLine(i: Image): string {
  const used = i.agents.length ? `used by ${i.agents.join(', ')}` : `not used by any agent: ${removeCommand(i.person)}`;
  return `  ${i.person.padEnd(28)} ${gib(i.real)} on disk of ${gib(i.size)}  changed ${day(i.changed)}  ${used}`;
}

// A time as the name of an archived image: 20260102-030405.
export function compact(at: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
}

export function peekPath(cfg: Cluster, name: string): string {
  return `${cfg.data}/hub/watch/peek/${name}.json`;
}

// The folders of `du -x -B1 --max-depth` over the mount `mnt`, relative to it (the mount itself left out).
export function peekFolders(out: string, mnt: string): Folder[] {
  const folders: Folder[] = [];
  for (const line of out.split('\n')) {
    const at = line.indexOf('\t');
    if (at < 0) continue;
    const size = line.slice(0, at);
    const rel = relative(mnt, line.slice(at + 1)) || '.';
    if (/^\d+$/.test(size) && rel !== '.') folders.push({ path: rel, bytes: Number(size) });
  }
  return folders;
}
