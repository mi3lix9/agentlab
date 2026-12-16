// The launcher (cli/agentctl): valid sh, handed over to by Python, and a release built for HEAD.
import { describe, expect, test } from 'bun:test';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// self-contained (no workspace packages), so it runs in any checkout
const REPO = resolve(import.meta.dir, '..', '..', '..', '..');

const LAUNCHER = join(REPO, 'cli', 'agentctl');
const IN_GIT = Bun.spawnSync(['git', '-C', REPO, 'rev-parse', 'HEAD']).exitCode === 0;
// the cache the tests that don't look at the launcher's own share, so each install is not a download
const WARM_CACHE = process.env['BUN_INSTALL_CACHE_DIR'] ?? join(homedir(), '.bun', 'install', 'cache');

function run(cmd: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const p = Bun.spawnSync(cmd, { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}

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

  test.skipIf(!IN_GIT || process.getuid?.() !== 0)(
    'it builds the release for HEAD once, and another for an accepted overlay, full or partial',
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
        };
        const head = run(['git', '-C', REPO, 'rev-parse', 'HEAD']).out.trim();
        const first = run([LAUNCHER, '--help'], env);
        expect(first.code).toBe(0);
        expect(first.out).toMatch(/agentctl: built release [0-9a-f]{8} in \d+s \(unpack \d+s, install \d+s, /);
        expect(first.out).toContain('built, web and commands');
        expect(first.out).toContain('web app built, ');
        expect(first.out).toMatch(/agent commands \(\d+ built, 0 reused\)/);
        // the packages are cached in the install's own folder, not HOME's: every build then finds them
        expect(readdirSync(`${d}/bun/cache`).length).toBeGreaterThan(0);
        expect(readlinkSync(`${d}/rel/current`)).toBe(`${head}-none`);
        expect(existsSync(`${d}/rel/${head}-none/.built`)).toBe(true);
        // built for containers that mount it: the web app is in it and the marker says so
        expect(existsSync(`${d}/rel/${head}-none/apps/backend/static/index.html`)).toBe(true);
        expect(readFileSync(`${d}/rel/${head}-none/.layout`, 'utf8').trim()).toBe('3');
        expect(existsSync(`${d}/rel/${head}-none/bin/agent-worker`)).toBe(true); // the agents' commands
        // the first release seeds this install's own pins: later pulls keep them
        const images = (path: string): object => (JSON.parse(readFileSync(path, 'utf8')) as { images: object }).images;
        expect(images(`${d}/data/state/deps/pins.json`)).toEqual(images(`${REPO}/versions.json`));
        const lock = run(['sh', '-c', `git -C ${REPO} show HEAD:bun.lock | sha256sum | cut -c1-64`]).out.trim();
        mkdirSync(`${d}/data/state/deps/overlay`, { recursive: true });
        writeFileSync(`${d}/data/state/deps/overlay/overlay.json`, `{"baseLock": "${lock}", "npm": {}}\n`);
        const second = run([LAUNCHER, '--help'], env);
        expect(second.code).toBe(0);
        // the next release of the same code takes the last one's template, web app and agent commands
        expect(second.out).toContain('reused, web and commands');
        expect(second.out).toContain('web app reused, ');
        expect(second.out).toMatch(/agent commands \(0 built, \d+ reused\)/);
        expect(existsSync(`${d}/rel/${readlinkSync(`${d}/rel/current`)}/bin/agent-worker`)).toBe(true);
        const full = readlinkSync(`${d}/rel/current`);
        expect(full).toMatch(new RegExp(`^${head}-[0-9a-f]{12}$`));
        // made against another lock: a release of its own that takes the pins, not the packages, and says which
        const traefik = 'traefik:v99.0.0';
        writeFileSync(
          `${d}/data/state/deps/overlay/overlay.json`,
          JSON.stringify({ baseLock: '0000', npm: { zod: '99.0.0' }, images: { traefik } }, null, 2),
        );
        const partial = run([LAUNCHER, '--help'], env);
        expect(partial.code).toBe(0);
        expect(partial.out).toContain('(zod 99.0.0) are skipped');
        const name = readlinkSync(`${d}/rel/current`);
        expect(name).toMatch(new RegExp(`^${head}-[0-9a-f]{12}-partial$`));
        expect(name).not.toBe(full);
        expect(readFileSync(`${d}/rel/${name}/versions.json`, 'utf8')).toContain(traefik);
        expect(readFileSync(`${d}/data/state/deps/pins.json`, 'utf8')).toContain(traefik);
        expect(readFileSync(`${d}/rel/${name}/bun.lock`, 'utf8')).toBe(
          run(['git', '-C', REPO, 'show', 'HEAD:bun.lock']).out,
        );
        // held after a rollback: current stays, the partial release isn't built again
        rmSync(`${d}/rel/current`);
        symlinkSync(full, `${d}/rel/current`);
        writeFileSync(`${d}/rel/held`, `${name}\n`);
        expect(run([LAUNCHER, '--help'], env).code).toBe(0);
        expect(readlinkSync(`${d}/rel/current`)).toBe(full);
      } finally {
        rmSync(d, { recursive: true, force: true });
      }
    },
    180_000,
  );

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
