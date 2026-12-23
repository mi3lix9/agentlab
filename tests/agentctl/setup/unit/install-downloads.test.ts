// What the host's install steps download and run as root: Tailscale and NetBird come from their signed apt repositories,
// Coolify's installer is downloaded whole before it runs, and the host agent's Bun is checked against the signed
// checksums of its release. The scripts run for real under bash with the programs that reach the network or the
// machine (curl, apt-get, dpkg, docker, unzip) replaced by stubs.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REPO } from '#tests/agentctl/support/helpers.ts';

const INSTALL = join(REPO, 'host', 'install');
let dir: string;
let stubs: string;
let log: string;

const stub = (name: string, body: string): void => {
  writeFileSync(join(stubs, name), `#!/bin/bash\n${body}\n`);
  chmodSync(join(stubs, name), 0o755);
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentctl-downloads-'));
  log = join(dir, 'log');
});
// every test starts with no stubs: tests run in any order, and a stub one test replaces must not reach another
beforeEach(() => {
  stubs = mkdtempSync(join(dir, 'bin-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// what `bash -c` printed and whether it succeeded, with the stubs first on the PATH
function bash(code: string, env: Record<string, string> = {}): { out: string; rc: number } {
  writeFileSync(log, '');
  const run = Bun.spawnSync(['bash', '-c', code], { env: { PATH: `${stubs}:/usr/bin:/bin`, HOME: dir, ...env } });
  return { out: `${run.stdout.toString()}${run.stderr.toString()}`, rc: run.exitCode };
}

describe('Signed apt repositories', () => {
  const keyrings = (): string => join(dir, 'keyrings');
  const sources = (): string => join(dir, 'sources');

  beforeEach(() => {
    // every package is installed already, so apt_install does nothing; curl serves $KEY; gpg --dearmor copies its input
    stub('dpkg', 'echo "Status: install ok installed"');
    stub('apt-get', `echo "apt-get $*" >>"${log}"`);
    stub(
      'curl',
      `out=; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; case $1 in http*) url=$1 ;; esac; shift; done; echo "curl $url" >>"${log}"; printf '%s' "$KEY" >"$out"`,
    );
    stub(
      'gpg',
      `out=; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; in=$1; shift; done; echo "gpg dearmor" >>"${log}"; printf dearmored >"$out"`,
    );
  });

  const apt = (key: string, name = 'vendor'): { out: string; rc: number } =>
    bash(
      `source "${INSTALL}/lib.sh"; keyrings="${keyrings()}"; apt_sources="${sources()}"; ` +
        `apt_repo ${name} https://pkgs.example.com/key https://pkgs.example.com/deb stable main`,
      { KEY: key },
    );

  test('an armored key is converted and the source trusts that key alone', () => {
    const { rc } = apt('-----BEGIN PGP PUBLIC KEY BLOCK-----\nabc\n');
    expect(rc).toBe(0);
    expect(readFileSync(join(keyrings(), 'vendor-archive-keyring.gpg'), 'utf8')).toBe('dearmored');
    expect(readFileSync(join(sources(), 'vendor.list'), 'utf8')).toBe(
      `deb [signed-by=${keyrings()}/vendor-archive-keyring.gpg] https://pkgs.example.com/deb stable main\n`,
    );
    expect(readFileSync(log, 'utf8')).toContain('curl https://pkgs.example.com/key');
  });

  test('a binary key is used as it is', () => {
    const { rc } = apt('binary-key-bytes', 'other');
    expect(rc).toBe(0);
    expect(readFileSync(join(keyrings(), 'other-archive-keyring.gpg'), 'utf8')).toBe('binary-key-bytes');
    expect(readFileSync(log, 'utf8')).not.toContain('gpg dearmor');
  });

  test('a key that does not download leaves no source behind', () => {
    stub('curl', 'exit 22');
    expect(apt('x', 'failed').rc).not.toBe(0);
    expect(existsSync(join(sources(), 'failed.list'))).toBe(false);
  });

  test('Tailscale and NetBird install from their vendor repositories, and no step pipes a download into a shell', () => {
    const script = (name: string): string => readFileSync(join(INSTALL, name), 'utf8');
    expect(script('30-tailscale.sh')).toContain('apt_repo tailscale "https://pkgs.tailscale.com/stable/${ID}/');
    expect(script('30-tailscale.sh')).toContain('apt_install tailscale tailscale-archive-keyring');
    expect(script('30-netbird.sh')).toContain('apt_repo netbird https://pkgs.netbird.io/debian/public.key');
    for (const name of ['10-docker.sh', '30-tailscale.sh', '30-netbird.sh', '40-cloudflared.sh', '50-coolify.sh']) {
      expect(script(name)).not.toMatch(/curl[^\n]*\|\s*(sudo\s+)?(env[^|\n]*)?\s*(ba)?sh\b/);
      expect(script(name)).not.toMatch(/curl[^\n]*\|\s*\n\s*env[^\n]*\bbash\b/);
    }
  });
});

describe('Coolify’s installer', () => {
  test('it is downloaded whole to a file and run from there with the admin account in its environment', () => {
    const data = join(dir, 'coolify-data');
    mkdirSync(data);
    const marker = join(dir, 'coolify-ran');
    stub('docker', 'exit 1'); // no Coolify container yet
    stub(
      'curl',
      `out=; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; url=$1; shift; done; echo "curl -o $url" >>"${log}"; ` +
        `printf '%s\\n' 'echo "$ROOT_USER_EMAIL $ROOT_USERNAME" >"$MARKER"' >"$out"`,
    );
    const { out } = bash(`bash "${INSTALL}/50-coolify.sh"`, {
      AGENTLAB_DEPLOY: 'coolify',
      AGENTLAB_DATA: data,
      AGENTLAB_ADMIN_EMAIL: 'admin@example.com',
      AGENTLAB_COOLIFY_TOKEN: join(data, 'no-token'),
      AGENTLAB_COOLIFY_URL: 'http://127.0.0.1:8000',
      AGENTLAB_COOLIFY_DOMAIN: '',
      MARKER: marker,
    });
    expect(out).toContain('changed: installed Coolify');
    expect(readFileSync(log, 'utf8')).toContain('curl -o https://cdn.coollabs.io/coolify/install.sh');
    expect(readFileSync(marker, 'utf8').trim()).toBe('admin@example.com admin');
  });

  test('a download that fails runs nothing', () => {
    const data = join(dir, 'coolify-data-failed');
    mkdirSync(data);
    const marker = join(dir, 'coolify-not-run');
    stub('docker', 'exit 1');
    stub('curl', 'exit 56'); // the connection broke before the script was whole
    const { rc } = bash(`bash "${INSTALL}/50-coolify.sh"`, {
      AGENTLAB_DEPLOY: 'coolify',
      AGENTLAB_DATA: data,
      AGENTLAB_ADMIN_EMAIL: 'admin@example.com',
      AGENTLAB_COOLIFY_TOKEN: join(data, 'no-token'),
      AGENTLAB_COOLIFY_URL: 'http://127.0.0.1:8000',
      AGENTLAB_COOLIFY_DOMAIN: '',
      MARKER: marker,
    });
    expect(rc).toBe(1);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('The host agent’s Bun', () => {
  // a copy of host/hostagent/bun.sh beside a release key made here, signing the checksums of a stand-in zip
  let tree: string;
  let served: string;
  let home: string;
  let releaseHome: string; // the gnupg folder of the release key
  const gpg = (args: string[], gnupg: string, input?: string): void => {
    const run = Bun.spawnSync(['gpg', '--homedir', gnupg, '--batch', '--pinentry-mode', 'loopback', ...args], {
      env: { PATH: '/usr/bin:/bin' },
      ...(input === undefined ? {} : { stdin: new TextEncoder().encode(input) }),
    });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
  };
  const makeKey = (name: string): string => {
    const gnupg = join(dir, `gnupg-${name}`);
    mkdirSync(gnupg, { mode: 0o700 });
    gpg(['--passphrase', '', '--quick-generate-key', `${name}@example.com`, 'default', 'default', 'never'], gnupg);
    return gnupg;
  };

  beforeAll(() => {
    tree = join(dir, 'tree');
    mkdirSync(join(tree, 'host', 'hostagent'), { recursive: true });
    mkdirSync(join(tree, 'cli'));
    cpSync(join(REPO, 'host', 'hostagent', 'bun.sh'), join(tree, 'host', 'hostagent', 'bun.sh'));
    const release = makeKey('release');
    const exported = Bun.spawnSync(['gpg', '--homedir', release, '--armor', '--export'], {
      env: { PATH: '/usr/bin:/bin' },
    });
    writeFileSync(join(tree, 'cli', 'bun-release-key.asc'), exported.stdout);
    home = join(dir, 'bun-home');
    served = join(dir, 'served');
    mkdirSync(served);
    releaseHome = release;
  });

  // the real gpg checks the signature, so it is not stubbed here
  beforeEach(() => {
    // curl copies what the URL's file name is in $SERVED; unzip makes the folder the zip holds, whose bun says its version
    stub(
      'curl',
      'out=; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; url=$1; shift; done; cp "$SERVED/${url##*/}" "$out"',
    );
    stub(
      'unzip',
      'while [ $# -gt 0 ]; do [ "$1" = -d ] && to=$2; case $1 in *.zip) zip=$1 ;; esac; shift; done; ' +
        'folder="$to/$(basename "$zip" .zip)"; mkdir -p "$folder"; printf "#!/bin/sh\\necho 9.9.9\\n" >"$folder/bun"',
    );
    stub('uname', 'echo x86_64');
  });

  // serves the zip `name` and a checksum list, signed by the key in `by`, that gives the checksum of `listed`
  function sign(name: string, zip: string, listed: string, by = releaseHome): void {
    writeFileSync(join(served, `${name}.zip`), zip);
    const sum = new Bun.CryptoHasher('sha256').update(listed).digest('hex');
    writeFileSync(join(dir, 'sums.txt'), `${sum}  ${name}.zip\n`);
    gpg(['--yes', '--output', join(served, 'SHASUMS256.txt.asc'), '--clearsign', join(dir, 'sums.txt')], by);
  }

  const run = (): { out: string; rc: number } => {
    rmSync(home, { recursive: true, force: true });
    return bash(`bash "${join(tree, 'host', 'hostagent', 'bun.sh')}"`, { SERVED: served, BUN_INSTALL: home });
  };
  // as bun.sh picks it: a host with no readable /proc/cpuinfo (the deps job's sandbox hides it) gets the baseline build
  const cpuinfo = (): string => (existsSync('/proc/cpuinfo') ? readFileSync('/proc/cpuinfo', 'utf8') : '');
  const target = (): string => (/\bavx2\b/.test(cpuinfo()) ? 'linux-x64' : 'linux-x64-baseline');

  test('a zip whose checksum is in the signed list is installed', () => {
    sign(`bun-${target()}`, 'the zip', 'the zip');
    expect(run().rc).toBe(0);
    expect(readFileSync(join(home, 'bin', 'bun'), 'utf8')).toContain('9.9.9');
  });

  test('a zip that is not the one the list names is not installed', () => {
    sign(`bun-${target()}`, 'the zip', 'another zip');
    expect(run().rc).not.toBe(0);
    expect(existsSync(join(home, 'bin', 'bun'))).toBe(false);
  });

  test('a list signed by another key is not trusted', () => {
    sign(`bun-${target()}`, 'the zip', 'the zip', makeKey('other'));
    expect(run().rc).not.toBe(0);
    expect(existsSync(join(home, 'bin', 'bun'))).toBe(false);
  });

  test('a list with no checksum for the zip installs nothing', () => {
    sign('bun-some-other-target', 'the zip', 'the zip');
    expect(run().rc).not.toBe(0);
    expect(existsSync(join(home, 'bin', 'bun'))).toBe(false);
  });
});
