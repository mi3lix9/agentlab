// Every program's entry file imported from an assembled release folder, the way a service loads it at start: a module
// that can't be found, or code that throws when it is loaded, fails here and not on a deploy (a missing export made the
// hub, Docket and the T3 frontend crash at start once, from a release the checkout's own install would have run).
// Usage: bun scripts/ci/entries.ts [release folder]   (default: this checkout; the release folder is a production install)
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const release = resolve(process.argv[2] ?? join(import.meta.dir, '..', '..'));
const folder = join(release, 'apps', 'backend', 'src', 'entry');
const entries = readdirSync(folder, { withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith('.ts'))
  .map((e) => e.name)
  .sort();
if (!entries.length) {
  process.stderr.write(`no entry files in ${folder}\n`);
  process.exit(1);
}

let failed = 0;
for (const name of entries) {
  const run = Bun.spawnSync([process.execPath, '-e', `await import(${JSON.stringify(join(folder, name))})`], {
    cwd: release,
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
  });
  if (run.exitCode === 0) {
    process.stdout.write(`ok    ${name}\n`);
    continue;
  }
  failed++;
  process.stdout.write(`FAIL  ${name}\n${run.stderr.toString().trim()}\n`);
}
process.exit(failed ? 1 : 0);
