// host/install/20-sysbox.sh: the pinned Sysbox is installed or an older one upgraded (with its published checksum
// checked), and fuse3 comes first. The functions run for real under bash with the programs that reach the machine
// (curl, jq, apt-get, docker, dpkg-query) replaced by stubs that log what they are asked.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SYSBOX_VERSION } from '#agentctl/src/features/setup/utils/preflight.ts';
import { stepVars } from '#agentctl/src/features/setup/utils/install.ts';
import { REPO, resolve } from '#tests/agentctl/support/helpers.ts';

const SCRIPT = join(REPO, 'host', 'install', '20-sysbox.sh');
let dir: string;
let stubs: string;
let log: string;

const stub = (name: string, body: string): void => {
  writeFileSync(join(stubs, name), `#!/bin/bash\n${body}\n`);
  chmodSync(join(stubs, name), 0o755);
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentctl-sysbox-'));
  stubs = join(dir, 'bin');
  log = join(dir, 'log');
  mkdirSync(stubs);
  // the installed Sysbox is what $INSTALLED says; its published checksum is $PUBLISHED (the deb is the text "deb")
  stub('dpkg-query', 'if [ -n "$INSTALLED" ]; then echo "installed $INSTALLED"; else exit 1; fi');
  stub('docker', 'exit 0');
  stub('jq', 'cat >/dev/null; echo "$PUBLISHED"'); // reads its input, or curl's write ends in a broken pipe
  stub(
    'curl',
    'out=; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done; if [ -n "$out" ]; then printf deb >"$out"; else echo "{}"; fi',
  );
  stub('apt-get', `echo "apt-get $*" >>"${log}"`);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// what `bash -c` printed and whether it succeeded, with the stubs first on the PATH
function bash(code: string, env: Record<string, string> = {}): { out: string; rc: number } {
  writeFileSync(log, '');
  const run = Bun.spawnSync(['bash', '-c', `source "${SCRIPT}"; ${code}`], {
    env: { PATH: `${stubs}:/usr/bin:/bin`, AGENTLAB_SYSBOX_VERSION: SYSBOX_VERSION, ...env },
  });
  return { out: `${run.stdout.toString()}${run.stderr.toString()}`, rc: run.exitCode };
}

const DEB_SHA = new Bun.CryptoHasher('sha256').update('deb').digest('hex');

describe('Which Sysbox is there', () => {
  test('the installed version is its upstream part, and none when it is not installed', () => {
    expect(bash('installed_version', { INSTALLED: '0.6.7-0.linux' }).out.trim()).toBe('0.6.7');
    expect(bash('installed_version', { INSTALLED: '' }).out.trim()).toBe('');
  });

  test('the pinned version comes from agentctl, and the script refuses to run without it', () => {
    expect(stepVars(resolve(), '/etc/agentlab/cluster.toml')['AGENTLAB_SYSBOX_VERSION']).toBe(SYSBOX_VERSION);
    const run = Bun.spawnSync(['bash', SCRIPT], { env: { PATH: '/usr/bin:/bin', AGENTLAB_ISOLATION: 'sysbox' } });
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr.toString()).toContain('AGENTLAB_SYSBOX_VERSION');
  });
});

describe('Installing or upgrading', () => {
  test('the pinned version or newer is left alone: nothing downloaded, nothing installed', () => {
    for (const have of [SYSBOX_VERSION, '0.8.0-0.linux']) {
      const { out, rc } = bash('install_sysbox', { INSTALLED: have });
      expect([rc, out]).toEqual([0, expect.stringContaining('ok: Sysbox CE') as unknown as string]);
      expect(readFileSync(log, 'utf8')).toBe('');
    }
  });

  test('an older one is upgraded to the pin, once its published checksum matches', () => {
    const { out, rc } = bash('install_sysbox', { INSTALLED: '0.6.7-0.linux', PUBLISHED: DEB_SHA });
    expect(rc).toBe(0);
    expect(out).toContain(`Sysbox CE 0.6.7 is older than ${SYSBOX_VERSION}: upgrading`);
    expect(out).toContain(`changed: installed Sysbox CE ${SYSBOX_VERSION} (was 0.6.7)`);
    expect(readFileSync(log, 'utf8')).toMatch(/apt-get install -y -qq .*sysbox-ce_0\.7\.1\.linux_.*\.deb/);
  });

  test('none installed gets the pin too', () => {
    const { out, rc } = bash('install_sysbox', { INSTALLED: '', PUBLISHED: DEB_SHA });
    expect(rc).toBe(0);
    expect(out).toContain(`changed: installed Sysbox CE ${SYSBOX_VERSION}`);
    expect(out).not.toContain('(was');
  });

  test('a checksum that is missing or different installs nothing', () => {
    for (const published of ['', 'null', '0'.repeat(64)]) {
      const { out, rc } = bash('install_sysbox', { INSTALLED: '0.6.7-0.linux', PUBLISHED: published });
      expect(rc).toBe(1);
      expect(out).toContain('published checksum missing or different; not installing');
      expect(readFileSync(log, 'utf8')).not.toContain('sysbox-ce_');
    }
  });
});

describe('fuse3', () => {
  test('it is installed before Sysbox, and what Sysbox needs from it is checked after', () => {
    const text = readFileSync(SCRIPT, 'utf8');
    const main = text.slice(text.indexOf('main() {'));
    expect(main.indexOf('install_fuse')).toBeGreaterThan(-1);
    expect(main.indexOf('install_fuse')).toBeLessThan(main.indexOf('install_sysbox'));
    expect(text).toContain('apt_install fuse3');
    expect(text).toContain('have fusermount3 ||');
  });
});
