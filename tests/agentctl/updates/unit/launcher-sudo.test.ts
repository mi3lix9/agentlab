// The launcher (cli/agentctl) run through sudo: a caller whose sudo rule names only the launcher must not be able to
// pick the code or the config root runs (a --config of their own, a checkout or folders they can write), and a
// non-root caller must reach git on the root-owned checkout. A fake sudo stands in for the real one.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  chownSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const REPO = resolve(import.meta.dir, '..', '..', '..', '..');
const LAUNCHER = join(REPO, 'cli', 'agentctl');
const AS_ROOT = process.getuid?.() === 0;
const CALLER = '65534'; // nobody: any uid that is not root
const RESTRICTED = '    (root) NOPASSWD: /somewhere/cli/agentctl *'; // what `sudo -l` shows for the one-rule sudoers
const UNRESTRICTED = '    (ALL : ALL) ALL';

let d: string;

function run(cmd: string[], env: Record<string, string> = {}): { code: number; out: string } {
  const p = Bun.spawnSync(cmd, { env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}

// What sudo says the caller may run: the launcher asks `sudo -n -U <caller> -l`.
function fakeSudo(listing: string): void {
  mkdirSync(`${d}/bin`, { recursive: true });
  writeFileSync(`${d}/bin/sudo`, `#!/bin/sh\nprintf '%s\\n' 'Matching Defaults entries' '' '${listing}'\n`);
  chmodSync(`${d}/bin/sudo`, 0o755);
}

// A checkout of its own and a built release whose main.ts says it ran and with what.
function rig(): void {
  mkdirSync(`${d}/bun/1.4.5`, { recursive: true });
  symlinkSync(process.execPath, `${d}/bun/1.4.5/bun`);
  symlinkSync('1.4.5', `${d}/bun/current`);
  mkdirSync(`${d}/rel/current/apps/agentctl/src`, { recursive: true });
  writeFileSync(`${d}/rel/current/.built`, '');
  writeFileSync(
    `${d}/rel/current/apps/agentctl/src/main.ts`,
    'process.stdout.write("ran " + process.argv.slice(2).join(" ") + " limited=" + (process.env.AGENTLAB_SUDO_LIMITED ?? "unset"));\n',
  );
  writeFileSync(`${d}/cluster.toml`, `[cluster]\nname = "t"\ndata = "${d}/data"\n`);
  mkdirSync(`${d}/checkout/cli`, { recursive: true });
  copyFileSync(LAUNCHER, `${d}/checkout/cli/agentctl`);
  chmodSync(`${d}/checkout/cli/agentctl`, 0o755);
  writeFileSync(`${d}/checkout/.bun-version`, '1.4.5\n');
  writeFileSync(`${d}/checkout/cli/bun-release-key.asc`, '');
  for (const git of [
    ['init', '-q'],
    ['add', '-A'],
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'one'],
  ])
    expect(run(['git', '-C', `${d}/checkout`, ...git]).code).toBe(0);
}

const launcher = (): string => `${d}/checkout/cli/agentctl`;

// root through sudo for CALLER, with the folders the launcher reads from in the temp folder
function viaSudo(args: string[], extra: Record<string, string> = {}): { code: number; out: string } {
  return run([launcher(), ...args], {
    AGENTLAB_RELEASES: `${d}/rel`,
    AGENTLAB_BUN_ROOT: `${d}/bun`,
    AGENTLAB_CONFIG: `${d}/cluster.toml`,
    SUDO_UID: CALLER,
    SUDO_USER: 'nobody',
    PATH: `${d}/bin:${process.env['PATH'] ?? ''}`,
    ...extra,
  });
}

// a config of the caller's own: the file is theirs
function ownConfig(): string {
  writeFileSync(`${d}/own.toml`, `[cluster]\nname = "own"\ndata = "${d}/data"\nisolation = "unconfined"\n`);
  chownSync(`${d}/own.toml`, Number(CALLER), Number(CALLER));
  return `${d}/own.toml`;
}

beforeEach(() => {
  d = mkdtempSync(join(tmpdir(), 'agentctl-sudo-'));
  rig();
  fakeSudo(RESTRICTED);
});

afterEach(() => {
  rmSync(d, { recursive: true, force: true });
});

describe.skipIf(!AS_ROOT)('Launcher through sudo', () => {
  test("a --config the caller owns is refused, so their own TOML can't be run as root", () => {
    const own = ownConfig();
    for (const flag of [['--config', own], [`--config=${own}`]]) {
      const out = viaSudo([...flag, 'update', '--dry-run']);
      expect(out.code).toBe(1);
      expect(out.out).toContain(`config ${own} can be changed by someone other than root`);
      expect(out.out).not.toContain('ran ');
    }
  });

  test('a config that others can write, or in a folder they can write, is refused', () => {
    chmodSync(`${d}/cluster.toml`, 0o666);
    expect(viaSudo(['--config', `${d}/cluster.toml`, 'update', '--dry-run']).code).toBe(1);
    chmodSync(`${d}/cluster.toml`, 0o640);
    chmodSync(`${d}/cluster.toml`, 0o660); // the group
    expect(viaSudo(['--config', `${d}/cluster.toml`, 'update', '--dry-run']).code).toBe(1);
    chmodSync(`${d}/cluster.toml`, 0o640);
    mkdirSync(`${d}/shared`, { mode: 0o777 });
    chmodSync(`${d}/shared`, 0o777);
    writeFileSync(`${d}/shared/c.toml`, `[cluster]\nname = "t"\n`);
    expect(viaSudo(['--config', `${d}/shared/c.toml`, 'update', '--dry-run']).code).toBe(1);
    // a link the caller could repoint: in a folder they can write
    symlinkSync(`${d}/cluster.toml`, `${d}/shared/link.toml`);
    expect(viaSudo(['--config', `${d}/shared/link.toml`, 'update', '--dry-run']).code).toBe(1);
  });

  test('the last --config wins in the launcher as in agentctl, so the one it checks is the one agentctl reads', () => {
    const own = ownConfig();
    expect(viaSudo(['--config', `${d}/cluster.toml`, `--config=${own}`, 'update', '--dry-run']).code).toBe(1);
    expect(viaSudo([`--config=${own}`, '--config', `${d}/cluster.toml`, 'update', '--dry-run']).out).toContain('ran');
  });

  test('a config root owns and others cannot write runs as it did', () => {
    const out = viaSudo(['--config', `${d}/cluster.toml`, 'update', '--dry-run']);
    expect(out.out).toContain('ran --config');
    expect(out.code).toBe(0);
    // one that is not there yet (setup writes it) is judged by the folder it will be made in
    expect(viaSudo(['--config', `${d}/new/cluster.toml`, 'update', '--dry-run']).code).toBe(0);
  });

  test('a checkout the caller could change is refused: the launcher, its .git, and the folders above', () => {
    const folder = `${d}/checkout/cli`;
    chmodSync(folder, 0o777);
    expect(viaSudo(['update', '--dry-run']).out).toContain('can be changed by someone other than root');
    chmodSync(folder, 0o755);
    chmodSync(`${d}/checkout/cli/agentctl`, 0o775);
    expect(viaSudo(['update', '--dry-run']).code).toBe(1);
    chmodSync(`${d}/checkout/cli/agentctl`, 0o755);
    chownSync(`${d}/checkout/.git/HEAD`, Number(CALLER), Number(CALLER));
    const out = viaSudo(['update', '--dry-run']);
    expect(out.code).toBe(1);
    expect(out.out).toContain('the checkout');
    chownSync(`${d}/checkout/.git/HEAD`, 0, 0);
    chmodSync(d, 0o777); // the folder above the checkout
    expect(viaSudo(['update', '--dry-run']).code).toBe(1);
  });

  test('the folders it builds from and the package cache are checked too, whatever sets them', () => {
    chmodSync(`${d}/rel`, 0o777);
    expect(viaSudo(['update', '--dry-run']).out).toContain(`the releases folder ${d}/rel`);
    chmodSync(`${d}/rel`, 0o755);
    chmodSync(`${d}/bun`, 0o777);
    expect(viaSudo(['update', '--dry-run']).out).toContain(`Bun's folder ${d}/bun`);
    chmodSync(`${d}/bun`, 0o755);
    mkdirSync(`${d}/cache`, { mode: 0o777 });
    chmodSync(`${d}/cache`, 0o777);
    expect(viaSudo(['update', '--dry-run'], { AGENTLAB_BUN_CACHE: `${d}/cache` }).out).toContain("Bun's package cache");
  });

  test('a caller with full sudo is root anyway: what they own is used as it was', () => {
    fakeSudo(UNRESTRICTED);
    const own = ownConfig();
    chmodSync(`${d}/checkout/cli`, 0o777);
    const out = viaSudo(['--config', own, 'update', '--dry-run']);
    expect(out.out).toContain(`ran --config ${own}`);
    expect(out.code).toBe(0);
    // a rule that only looks like it: ALL commands but one is not named, so it is not trusted
    fakeSudo('    (ALL) NOPASSWD: ALL, !/usr/bin/su');
    expect(viaSudo(['--config', own, 'update', '--dry-run']).code).toBe(1);
  });

  test('root without sudo (a unit, the host, a root shell) is not checked at all', () => {
    const own = ownConfig();
    chmodSync(`${d}/checkout/cli`, 0o777);
    const out = viaSudo(['--config', own, 'update', '--dry-run'], { SUDO_UID: '', SUDO_USER: '' });
    expect(out.out).toContain('ran --config');
    expect(out.code).toBe(0);
    // sudo run by root itself (uid 0) is the same
    expect(viaSudo(['--config', own, 'update', '--dry-run'], { SUDO_UID: '0' }).code).toBe(0);
  });

  test('agentctl is told the caller is limited, and only then: never for full sudo or root without sudo, whatever the caller sets', () => {
    const args = ['--config', `${d}/cluster.toml`, 'update', '--dry-run'];
    expect(viaSudo(args).out).toContain('limited=1');
    expect(viaSudo(args, { AGENTLAB_SUDO_LIMITED: '0' }).out).toContain('limited=1');
    // sudo can't list what the caller may run: treated as limited
    writeFileSync(`${d}/bin/sudo`, '#!/bin/sh\nexit 1\n');
    expect(viaSudo(args).out).toContain('limited=1');
    fakeSudo(UNRESTRICTED);
    expect(viaSudo(args, { AGENTLAB_SUDO_LIMITED: '1' }).out).toContain('limited=unset');
    const noSudo = { SUDO_UID: '', SUDO_USER: '', AGENTLAB_SUDO_LIMITED: '1' };
    expect(viaSudo(args, noSudo).out).toContain('limited=unset');
    expect(viaSudo(args, { ...noSudo, SUDO_UID: '0' }).out).toContain('limited=unset');
  });

  test('--json says so as JSON', () => {
    const own = ownConfig();
    const out = viaSudo(['--config', own, '--json', 'update', '--dry-run']);
    expect(out.code).toBe(1);
    const report = JSON.parse(out.out.slice(out.out.indexOf('{'), out.out.lastIndexOf('}') + 1)) as {
      ok: boolean;
      exit: number;
      error: string;
    };
    expect(report.ok).toBe(false);
    expect(report.exit).toBe(1);
    expect(report.error).toContain('can be changed by someone other than root');
  });
});

describe.skipIf(!AS_ROOT)('Launcher as a user who is not root', () => {
  test('a release to build goes through sudo when sudo allows the launcher, though it would refuse `true`', () => {
    chmodSync(d, 0o755);
    rmSync(`${d}/rel/current`, { recursive: true });
    // the one-rule sudoers: the launcher may be run and listed, nothing else
    writeFileSync(
      `${d}/bin/sudo`,
      [
        '#!/bin/sh',
        'if [ "$1 $2 $3" = "-n -l ${AGENTLAB_TEST_LAUNCHER}" ]; then exit 0; fi',
        'if [ "$1 $2" = "-n ${AGENTLAB_TEST_LAUNCHER}" ]; then echo elevated; exit 0; fi',
        'exit 1',
        '',
      ].join('\n'),
    );
    const as = ['setpriv', `--reuid=${CALLER}`, `--regid=${CALLER}`, '--clear-groups'];
    const out = run([...as, launcher(), '--json', 'update'], {
      AGENTLAB_RELEASES: `${d}/rel`,
      AGENTLAB_BUN_ROOT: `${d}/bun`,
      AGENTLAB_CONFIG: `${d}/cluster.toml`,
      AGENTLAB_TEST_LAUNCHER: launcher(),
      PATH: `${d}/bin:${process.env['PATH'] ?? ''}`,
    });
    expect(out.out).toBe('elevated\n');
    expect(out.code).toBe(0);
  });

  test("git reads the root-owned checkout: no 'not a git checkout' (dubious ownership)", () => {
    chmodSync(d, 0o755);
    // the caller may not run the test's Bun: a stand-in that says what it was asked to run
    rmSync(`${d}/bun/1.4.5/bun`);
    writeFileSync(`${d}/bun/1.4.5/bun`, `#!/bin/sh\nshift\nprintf 'ran %s' "$*"\n`);
    chmodSync(`${d}/bun/1.4.5/bun`, 0o755);
    const as = ['setpriv', `--reuid=${CALLER}`, `--regid=${CALLER}`, '--clear-groups'];
    const out = run([...as, launcher(), 'update', '--dry-run'], {
      AGENTLAB_RELEASES: `${d}/rel`,
      AGENTLAB_BUN_ROOT: `${d}/bun`,
      AGENTLAB_CONFIG: `${d}/cluster.toml`,
    });
    expect(out.out).not.toContain('not a git checkout');
    expect(out.out).toBe('ran update --dry-run');
    expect(out.code).toBe(0);
  });
});
