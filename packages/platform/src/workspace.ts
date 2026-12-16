// The workspace's members, found where the root package.json's `workspaces` says they are (each entry a folder of
// members, `<folder>/*`): the one list agentctl, CI's selection and scripts/boundaries.ts read, so a new folder of
// members is added there alone. Node built-ins only: CI and the release overlay read it before anything is installed.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Member {
  name: string;
  dir: string; // repo-relative, e.g. packages/platform or apps/backend
  deps: string[]; // the @agentlab members it lists, dependencies and devDependencies
}

interface Manifest {
  name?: string;
  workspaces?: string[];
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const manifestOf = (path: string): Manifest => JSON.parse(readFileSync(path, 'utf8')) as Manifest;

// Every member under `root`, by folder; none when it has no package.json (a tree being put together).
export function workspaceMembers(root: string): Member[] {
  const top = join(root, 'package.json');
  if (!existsSync(top)) return [];
  const out: Member[] = [];
  for (const glob of manifestOf(top).workspaces ?? []) {
    if (!glob.endsWith('/*')) throw new Error(`workspaces entry ${glob}: only <folder>/* is understood`);
    const folder = glob.slice(0, -2);
    if (!existsSync(join(root, folder))) continue;
    for (const entry of readdirSync(join(root, folder))) {
      const manifest = join(root, folder, entry, 'package.json');
      if (!existsSync(manifest)) continue;
      const pkg = manifestOf(manifest);
      const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((d) =>
        d.startsWith('@agentlab/'),
      );
      out.push({ name: String(pkg.name), dir: `${folder}/${entry}`, deps });
    }
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir));
}
