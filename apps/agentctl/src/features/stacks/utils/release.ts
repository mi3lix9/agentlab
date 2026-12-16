// How a release folder is built: one commit's code built once on the host (cli/agentctl, `git archive`, the frozen
// production install, then `finish` in release.service.ts). What runs from it reads its layout (layout.ts); nothing that
// does imports this, so a change to how releases are built is no change to what an apply does.

// The folders the web app is built from (what its Dockerfile copied), and what every install reads.
export const WEB_FOLDERS = ['apps/web', 'packages/core', 'packages/ui'];
export const ROOT_FILES = ['package.json', 'bun.lock', 'bunfig.toml'];

// A script, style or icon of the web app's bundle: gzipped beside itself when over 1 KB.
export function gzippable(name: string): boolean {
  return /\.(js|css|svg|json)$/.test(name);
}

export const GZIP_OVER = 1024;

// What `finish` says it did.
export function finished(web: string, count: number, built: number, reused: number): string {
  return `web app ${web}, ${count} agent commands (${built} built, ${reused} reused)`;
}
