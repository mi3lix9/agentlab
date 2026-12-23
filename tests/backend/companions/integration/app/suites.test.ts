// The suites with other chat apps: the apps (COMPANION_TEST_APPS) are fixed when config.ts first loads, so each runs in a
// `bun test --isolate` of its own, from a hidden folder a plain `bun test` passes over. Each runs from the folder with
// the bunfig.toml (agentlab's root, or a companion checkout's own, where these tests sit at its root), so the test guard
// watches it too, and a suite that hangs is killed, never left running on. They run side by side: the file takes as long
// as its longest suite, not their sum.
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { expect, test } from 'bun:test';

const SUITES: Record<string, string> = {
  '.telegram': 'telegram',
  '.whatsapp': 'whatsapp',
  '.discord': 'discord',
  '.apps': 'slack,telegram,whatsapp',
  '.remote': 'slack', // its channels come from COMPANION_CHANNELS (.remote/channels.ts)
};
function rootOf(dir: string): string {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, 'bunfig.toml'))) return d;
    if (dirname(d) === d) return dir;
  }
}
const ROOT = rootOf(import.meta.dir);
const SUITE_MS = 120_000; // each takes seconds

for (const [folder, apps] of Object.entries(SUITES)) {
  const dir = join(import.meta.dir, folder);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.test.ts')) : [];
  test.concurrent.skipIf(!files.length)(
    `the ${apps} suite`,
    async () => {
      const env: Record<string, string | undefined> = { ...process.env, COMPANION_TEST_APPS: apps };
      delete env['COMPANION_TEST_ROOT']; // a fresh root of its own
      delete env['COMPANION_CHANNELS']; // its channels are its apps' (env.ts), or its own (.remote)
      const proc = Bun.spawn([process.execPath, 'test', '--isolate', `./${relative(ROOT, dir)}`], {
        cwd: ROOT,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: SUITE_MS,
        killSignal: 'SIGKILL',
      });
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      if (code !== 0) console.error(`${out}\n${err}`.split('\n').slice(-120).join('\n'));
      expect(proc.signalCode === 'SIGKILL' ? `killed after ${SUITE_MS / 1000} s` : code).toBe(0);
    },
    SUITE_MS + 10_000,
  );
}
