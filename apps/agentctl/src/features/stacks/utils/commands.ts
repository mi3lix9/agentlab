// The agent commands a release carries (<release>/bin, one bundle each): the previous release's bundle for each command
// whose inputs did not change, built for the rest. A command's inputs are the files its entry reaches through its
// imports, every manifest, the lock and the Bun that bundles it. Building them is commands.service.ts.
export const BUILDER = 'scripts/build-agent-tools.ts';
export const WORKSPACE_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

export interface Built {
  count: number;
  built: number;
  reused: number;
}

// Whether an entry file's name is a command's (a test beside it is not).
export function isCommandFile(file: string): boolean {
  return file.endsWith('.ts') && !file.endsWith('.test.ts');
}

// The keys a release recorded for its bundles, without what is not a key.
export function recordedKeys(got: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(got).filter((e): e is [string, string] => typeof e[1] === 'string'));
}
