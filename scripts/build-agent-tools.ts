// Builds one bundle per command (dist/<command>), as the agent image installs them in /usr/local/bin: run by the Bun
// the image carries. Each command is an entry of apps/backend/src/entry/agent-tools.
// Usage: bun scripts/build-agent-tools.ts [out dir [command...]] (the commands named, else all)
import { chmodSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';

export const BUN = '/opt/agentlab/bun/bun'; // the image's own Bun, never the agent's ~/.bun
const BACKEND = join(import.meta.dir, '..', 'apps', 'backend');
const BIN = join(BACKEND, 'src', 'entry', 'agent-tools');

export const COMMANDS = readdirSync(BIN)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => basename(f, '.ts'))
  .toSorted();

export async function build(out: string, only: readonly string[] = COMMANDS): Promise<string[]> {
  const built: string[] = [];
  for (const command of COMMANDS.filter((c) => only.includes(c))) {
    const result = await Bun.build({
      entrypoints: [join(BIN, `${command}.ts`)],
      target: 'bun',
      sourcemap: 'linked',
      banner: `#!${BUN}`,
      naming: command,
      outdir: out,
    });
    if (!result.success) throw new AggregateError(result.logs, `${command} did not build`);
    chmodSync(join(out, command), 0o755);
    built.push(command);
  }
  return built;
}

if (import.meta.main) {
  const out = process.argv[2] ?? join(BACKEND, 'dist');
  for (const command of await build(out, process.argv.length > 3 ? process.argv.slice(3) : COMMANDS))
    process.stdout.write(`built ${join(out, command)}\n`);
}
