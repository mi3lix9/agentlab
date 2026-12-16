// The package.json files of a workspace tree: the root's, then each member's, relative to it. Node built-ins only: the
// launcher runs the overlay script on a release before it has any packages, so nothing it imports may come from one (and
// a node_modules folder above the release would hide the workspace's own).

// A tree of files as the code that reads it sees it: `read` is undefined for a file that is not there, `list` is empty for
// a folder that is not.
export interface Files {
  read(rel: string): string | undefined;
  list(rel: string): string[];
}

export function manifests(files: Files): string[] {
  const out = ['package.json'];
  const top = files.read('package.json');
  if (top === undefined) return out;
  const workspaces = (JSON.parse(top) as { workspaces?: string[] }).workspaces ?? [];
  const members: string[] = [];
  for (const glob of workspaces) {
    if (!glob.endsWith('/*')) throw new Error(`workspaces entry ${glob}: only <folder>/* is understood`);
    const folder = glob.slice(0, -2);
    for (const entry of files.list(folder)) {
      if (files.read(`${folder}/${entry}/package.json`) !== undefined) members.push(`${folder}/${entry}/package.json`);
    }
  }
  return [...out, ...members.sort((a, b) => a.localeCompare(b))];
}
