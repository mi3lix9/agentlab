// Builds agentlab-local into one binary per system (Bun inside, so the person needs neither Node nor Bun) and the
// SHA256SUMS the install scripts check them against. Usage: bun scripts/build-local.ts [out dir] [target...]
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LOCAL = join(import.meta.dir, '..', 'apps', 'local');

// the asset's name: what install.sh and install.ps1 download for each system
export const TARGETS: Record<string, string> = {
  'darwin-arm64': 'bun-darwin-arm64',
  'darwin-x64': 'bun-darwin-x64-baseline',
  'linux-x64': 'bun-linux-x64-baseline', // baseline: runs on CPUs without AVX2 too
  'linux-arm64': 'bun-linux-arm64',
  'windows-x64': 'bun-windows-x64-baseline',
};

export const assetName = (target: string) => `agentlab-local-${target}${target.startsWith('windows') ? '.exe' : ''}`;

export const sumsLine = (file: string, name: string) =>
  `${createHash('sha256').update(readFileSync(file)).digest('hex')}  ${name}`;

export async function build(out: string, only: string[] = []): Promise<string[]> {
  mkdirSync(out, { recursive: true });
  const names: string[] = [];
  for (const [target, bunTarget] of Object.entries(TARGETS)) {
    if (only.length && !only.includes(target)) continue;
    const name = assetName(target);
    const result = await Bun.build({
      entrypoints: [join(LOCAL, 'src', 'main.ts')],
      compile: { target: bunTarget as Bun.Build.CompileTarget, outfile: join(out, name) },
      minify: true,
    });
    if (!result.success) throw new AggregateError(result.logs, `${target} did not build`);
    names.push(name);
  }
  writeFileSync(join(out, 'SHA256SUMS'), `${names.map((n) => sumsLine(join(out, n), n)).join('\n')}\n`);
  return names;
}

if (import.meta.main) {
  const [out = join(LOCAL, 'dist'), ...only] = process.argv.slice(2);
  for (const name of await build(out, only)) process.stdout.write(`built ${join(out, name)}\n`);
}
