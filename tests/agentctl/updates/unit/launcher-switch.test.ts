// The launcher (cli/agentctl): switching releases keeps the new one and one other.
import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IN_GIT, LAUNCHER, REPO, run, WARM_CACHE } from '#tests/agentctl/support/launcher.ts';

describe('Launcher', () => {
  test.skipIf(!IN_GIT || process.getuid?.() !== 0)(
    'switching releases keeps the new one and one other (the last good one, else the one used last), and one other Bun',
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
        utimesSync(`${d}/rel/${head}-none`, 1000, 1000);
        mkdirSync(`${d}/bun/cache`); // Bun's package cache, however old, is not an old Bun
        utimesSync(`${d}/bun/cache`, 500, 500);
        for (const [i, other] of ['a-none', 'b-none', 'c-none', 'stale.tmp'].entries()) {
          mkdirSync(`${d}/rel/${other}`);
          writeFileSync(`${d}/rel/${other}/.built`, '');
          utimesSync(`${d}/rel/${other}`, 2000 + i, 2000 + i);
        }
        symlinkSync('a-none', `${d}/rel/good`); // the last good release stays however old
        rmSync(`${d}/rel/current`);
        symlinkSync('c-none', `${d}/rel/current`);
        const again = run([LAUNCHER, '--help'], env);
        expect(again.out).toStartWith('usage: agentctl');
        expect(readlinkSync(`${d}/rel/current`)).toBe(`${head}-none`);
        expect(existsSync(`${d}/rel/${head}-none/apps/agentctl/src/main.ts`)).toBe(true);
        expect(readdirSync(`${d}/rel`).sort()).toEqual(['.lock', `${head}-none`, 'a-none', 'current', 'good'].sort());
        // the good one is current: the newest other stays; of the Bun versions, current and the newest other
        rmSync(`${d}/rel/good`);
        symlinkSync(`${head}-none`, `${d}/rel/good`);
        for (const [i, other] of ['x-none', 'y-none'].entries()) {
          mkdirSync(`${d}/rel/${other}`);
          writeFileSync(`${d}/rel/${other}/.built`, '');
          utimesSync(`${d}/rel/${other}`, 3000 + i, 3000 + i);
        }
        for (const [i, v] of ['1.0.0', '1.1.0'].entries()) {
          mkdirSync(`${d}/bun/${v}`);
          utimesSync(`${d}/bun/${v}`, 3000 + i, 3000 + i);
        }
        rmSync(`${d}/rel/current`);
        symlinkSync('a-none', `${d}/rel/current`);
        expect(run([LAUNCHER, '--help'], env).out).toStartWith('usage: agentctl');
        expect(readdirSync(`${d}/rel`).sort()).toEqual(['.lock', `${head}-none`, 'y-none', 'current', 'good'].sort());
        expect(readdirSync(`${d}/bun`).sort()).toEqual(['1.1.0', '1.4.5', 'cache', 'current']);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
