// The launcher (cli/agentctl): a release an update rolled back is not built again.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IN_GIT, LAUNCHER, REPO, run, WARM_CACHE } from '#tests/agentctl/support/launcher.ts';

describe('Launcher', () => {
  test.skipIf(!IN_GIT || process.getuid?.() !== 0)(
    'a release an update rolled back is not built again: the last good one runs, told it is held',
    () => {
      const d = mkdtempSync(join(tmpdir(), 'agentctl-launcher-'));
      try {
        mkdirSync(`${d}/bun/1.4.5`, { recursive: true });
        symlinkSync(process.execPath, `${d}/bun/1.4.5/bun`);
        symlinkSync('1.4.5', `${d}/bun/current`);
        writeFileSync(`${d}/cluster.toml`, `[cluster]\nname = "t"\ndata = "${d}/data"\n`);
        const env = {
          AGENTLAB_RELEASES: `${d}/rel`,
          AGENTLAB_BUN_ROOT: `${d}/bun`,
          AGENTLAB_CONFIG: `${d}/cluster.toml`,
          AGENTLAB_BUN_CACHE: WARM_CACHE,
        };
        const head = run(['git', '-C', REPO, 'rev-parse', 'HEAD']).out.trim();
        expect(run([LAUNCHER, '--help'], env).code).toBe(0);
        expect(run(['mv', `${d}/rel/${head}-none`, `${d}/rel/good-none`]).code).toBe(0);
        rmSync(`${d}/rel/current`);
        symlinkSync('good-none', `${d}/rel/current`);
        writeFileSync(`${d}/rel/held`, `${head}-none\n`);
        const held = run([LAUNCHER, '--help'], env);
        expect(held.out).toStartWith('usage: agentctl');
        expect(readlinkSync(`${d}/rel/current`)).toBe('good-none');
        expect(existsSync(`${d}/rel/${head}-none`)).toBe(false);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
