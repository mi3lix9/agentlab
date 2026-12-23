// The launcher (cli/agentctl): valid sh, handed over to by Python, stamped when it begins, and its update --force. The
// releases it builds are launcher-build, -switch and -held.
import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LAUNCHER, run } from '#tests/agentctl/support/launcher.ts';

describe('Launcher', () => {
  test('it is valid sh for sh, dash and bash', () => {
    for (const shell of ['sh', 'dash', 'bash'].filter((s) => Bun.which(s))) {
      expect(run([shell, '-n', LAUNCHER]).code).toBe(0);
    }
  });

  test.skipIf(!Bun.which('python3'))('run with python3 (the last Python update) it carries on in sh', () => {
    const { code, out } = run(['python3', LAUNCHER, '--help'], { AGENTLAB_DEV: '1' });
    expect(code).toBe(0);
    expect(out).toStartWith('usage: agentctl');
  });

  test('in development it runs the checkout with the Bun on PATH', () => {
    const { code, out } = run([LAUNCHER, '--help'], { AGENTLAB_DEV: '1' });
    expect(code).toBe(0);
    expect(out).toStartWith('usage: agentctl');
  });

  test('the run is stamped when the launcher begins, before any release is built', () => {
    const d = mkdtempSync(join(tmpdir(), 'agentctl-launcher-'));
    try {
      mkdirSync(`${d}/bun/1.4.5`, { recursive: true });
      symlinkSync(process.execPath, `${d}/bun/1.4.5/bun`);
      symlinkSync('1.4.5', `${d}/bun/current`);
      mkdirSync(`${d}/rel/current/apps/agentctl/src`, { recursive: true });
      writeFileSync(`${d}/rel/current/.built`, '');
      writeFileSync(
        `${d}/rel/current/apps/agentctl/src/main.ts`,
        'process.stdout.write(process.env["AGENTLAB_LAUNCHED"] ?? "none");\n',
      );
      writeFileSync(`${d}/cluster.toml`, `[cluster]\nname = "t"\ndata = "${d}/data"\n`);
      // a checkout of its own: the launcher asks git for HEAD, and a release it runs from has no .git
      mkdirSync(`${d}/checkout/cli`, { recursive: true });
      copyFileSync(LAUNCHER, `${d}/checkout/cli/agentctl`);
      chmodSync(`${d}/checkout/cli/agentctl`, 0o755);
      writeFileSync(`${d}/checkout/.bun-version`, '1.4.5\n');
      for (const git of [
        ['init', '-q'],
        ['add', '-A'],
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'],
      ])
        expect(run(['git', '-C', `${d}/checkout`, ...git]).code).toBe(0);
      const before = Date.now() / 1000;
      // a dry run takes the built release as it is; the stamp is the launcher's, whatever the caller had set
      const out = run([`${d}/checkout/cli/agentctl`, 'update', '--dry-run'], {
        AGENTLAB_RELEASES: `${d}/rel`,
        AGENTLAB_BUN_ROOT: `${d}/bun`,
        AGENTLAB_CONFIG: `${d}/cluster.toml`,
        AGENTLAB_LAUNCHED: '1',
      }).out;
      const stamp = Number(out);
      expect(stamp).toBeGreaterThanOrEqual(before - 1);
      expect(stamp).toBeLessThanOrEqual(Date.now() / 1000 + 1);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test.skipIf(process.getuid?.() !== 0)(
    "update --force lifts the hold on HEAD's release and switches to it in the same run; nothing else does",
    () => {
      const d = mkdtempSync(join(tmpdir(), 'agentctl-launcher-'));
      try {
        mkdirSync(`${d}/bun/1.4.5`, { recursive: true });
        symlinkSync(process.execPath, `${d}/bun/1.4.5/bun`);
        symlinkSync('1.4.5', `${d}/bun/current`);
        writeFileSync(`${d}/cluster.toml`, `[cluster]\nname = "t"\ndata = "${d}/data"\n`);
        mkdirSync(`${d}/checkout/cli`, { recursive: true });
        copyFileSync(LAUNCHER, `${d}/checkout/cli/agentctl`);
        chmodSync(`${d}/checkout/cli/agentctl`, 0o755);
        writeFileSync(`${d}/checkout/.bun-version`, '1.4.5\n');
        for (const git of [
          ['init', '-q'],
          ['add', '-A'],
          ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'],
        ])
          expect(run(['git', '-C', `${d}/checkout`, ...git]).code).toBe(0);
        const head = run(['git', '-C', `${d}/checkout`, 'rev-parse', 'HEAD']).out.trim();
        // two built releases: the last good one, and HEAD's, which an update rolled back
        for (const [name, says] of [
          ['good-none', 'OLD'],
          [`${head}-none`, 'NEW'],
        ] as const) {
          mkdirSync(`${d}/rel/${name}/apps/agentctl/src`, { recursive: true });
          writeFileSync(`${d}/rel/${name}/.built`, '');
          writeFileSync(`${d}/rel/${name}/.bun-version`, '1.4.5\n');
          writeFileSync(
            `${d}/rel/${name}/apps/agentctl/src/main.ts`,
            `process.stdout.write("${says} held=" + (process.env["AGENTLAB_HELD"] ?? "none"));\n`,
          );
        }
        const env = {
          AGENTLAB_RELEASES: `${d}/rel`,
          AGENTLAB_BUN_ROOT: `${d}/bun`,
          AGENTLAB_CONFIG: `${d}/cluster.toml`,
        };
        const launcher = `${d}/checkout/cli/agentctl`;
        const hold = (): void => {
          rmSync(`${d}/rel/current`, { force: true });
          symlinkSync('good-none', `${d}/rel/current`);
          writeFileSync(`${d}/rel/held`, `${head}-none\n`);
        };
        // held: the last good release runs, told so, whatever else is asked
        hold();
        for (const argv of [['update'], ['agent', 'update', '--force'], ['status', '--force']]) {
          expect(run([launcher, ...argv], env).out).toBe(`OLD held=${head}-none`);
          expect(readlinkSync(`${d}/rel/current`)).toBe('good-none');
          expect(readFileSync(`${d}/rel/held`, 'utf8').trim()).toBe(`${head}-none`);
        }
        // --force on update: the hold is lifted and HEAD's release runs, switched to
        const forced = run([launcher, '--config', `${d}/cluster.toml`, 'update', '--force'], env);
        expect(forced.out).toContain('was rolled back: deploying it anyway (--force)');
        expect(forced.out).toContain('NEW held=none');
        expect(readlinkSync(`${d}/rel/current`)).toBe(`${head}-none`);
        expect(existsSync(`${d}/rel/held`)).toBe(false);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
