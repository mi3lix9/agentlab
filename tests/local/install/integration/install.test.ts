// The install scripts against a fake release served here: they install only a download whose SHA-256 matches the
// release's SHA256SUMS (and, with a gh that can, whose build provenance verifies), then run it with the hub's arguments
// and ask nothing. gh is a fake one here.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = join(import.meta.dir, '..', '..', '..', '..', 'apps', 'local');
const BINARY = '#!/bin/sh\necho fake agentlab-local "$@"\n';
const NAMES = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'windows-x64'].map(
  (t) => `agentlab-local-${t}${t.startsWith('windows') ? '.exe' : ''}`,
);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

// a gh that logs its arguments and answers as FAKE_GH says: ok, fail (verification refuses) or old (no attestation command)
const FAKE_GH = `#!/bin/sh
echo "$@" >> "$FAKE_GH_LOG"
if [ "$FAKE_GH" = old ]; then echo 'unknown command "attestation" for "gh"' >&2; exit 1; fi
case "$*" in *--help*) echo '      --signer-workflow string'; exit 0 ;; esac
if [ "$FAKE_GH" = fail ]; then echo 'verification failed: no matching attestation' >&2; exit 1; fi
exit 0
`;

let sums = '';
let bundle: string | undefined;
let server: ReturnType<typeof Bun.serve>;
const roots: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) => {
      const name = new URL(req.url).pathname.slice(1);
      if (name === 'SHA256SUMS') return new Response(sums);
      if (name === 'attestations.jsonl' && bundle !== undefined) return new Response(bundle);
      return NAMES.includes(name) ? new Response(BINARY) : new Response('no', { status: 404 });
    },
  });
});

afterAll(async () => {
  await server.stop(true);
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

afterEach(() => {
  sums = '';
  bundle = undefined;
});

function home() {
  const root = mkdtempSync(join(tmpdir(), 'local-install-'));
  roots.push(root);
  return { root, bin: join(root, 'bin') };
}

// the gh the scripts use: none, or the fake one that answers `mode`; `calls()` is what it was asked
function gh(root: string, mode?: 'ok' | 'fail' | 'old') {
  const log = join(root, 'gh.log');
  if (!mode) return { env: { AGENTLAB_LOCAL_GH: join(root, 'no-gh') }, calls: () => '' };
  const path = join(root, 'gh');
  writeFileSync(path, FAKE_GH, { mode: 0o755 });
  const env = { AGENTLAB_LOCAL_GH: path, FAKE_GH: mode, FAKE_GH_LOG: log };
  return { env, calls: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') };
}

// `script`: piped in, as `curl … | sh -s` does; `extra`: more environment (the gh to use)
async function install(
  command: string[],
  root: string,
  bin: string,
  script?: Buffer,
  extra: Record<string, string> = {},
) {
  const proc = Bun.spawn(command, {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: root,
      AGENTLAB_LOCAL_BASE: `http://127.0.0.1:${server.port}`,
      AGENTLAB_LOCAL_DIR: bin,
      AGENTLAB_LOCAL_GH: join(root, 'no-gh'),
      ...extra,
    },
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: script ?? 'ignore',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out: `${out}${err}` };
}

describe('install.sh', () => {
  const sh = (root: string, bin: string, ...args: string[]) =>
    install(['sh', '-s', ...args], root, bin, readFileSync(join(APP, 'install.sh')));

  test('piped in with the hub’s command, it installs and runs the program with exactly those arguments', async () => {
    sums = NAMES.map((n) => `${sha(BINARY)}  ${n}`).join('\n');
    const { root, bin } = home();
    const r = await sh(root, bin, '--', '--hub', 'https://relay.example.com', '--agent', 'sara', '--code', 'ABCD-2345');
    expect(r.code).toBe(0);
    expect(r.out).toContain('fake agentlab-local --hub https://relay.example.com --agent sara --code ABCD-2345');
  });

  test('installs the download when its checksum matches, puts it on PATH and runs it', async () => {
    sums = NAMES.map((n) => `${sha(BINARY)}  ${n}`).join('\n');
    const { root, bin } = home();
    const r = await sh(root, bin);
    expect(r.out).toContain(`Installed agentlab-local in ${bin}`);
    expect(r.code).toBe(0);
    expect(readFileSync(join(bin, 'agentlab-local'), 'utf8')).toBe(BINARY);
    expect(r.out).toContain('fake agentlab-local');
    expect(r.out).toContain('Added ');
    expect(readFileSync(join(root, '.profile'), 'utf8')).toBe(`export PATH="${bin}:$PATH"\n`);
  });

  test('refuses a download whose checksum does not match, and installs nothing', async () => {
    sums = NAMES.map((n) => `${sha('something else')}  ${n}`).join('\n');
    const { root, bin } = home();
    const r = await sh(root, bin);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("checksum doesn't match");
    expect(existsSync(join(bin, 'agentlab-local'))).toBe(false);
  });

  test('refuses when SHA256SUMS does not list this system’s binary', async () => {
    sums = `${sha(BINARY)}  agentlab-local-other`;
    const { root, bin } = home();
    const r = await sh(root, bin);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('SHA256SUMS lists no agentlab-local-');
    expect(existsSync(join(bin, 'agentlab-local'))).toBe(false);
  });
});

describe('install.sh build provenance', () => {
  const sh = (root: string, bin: string, extra: Record<string, string>) =>
    install(['sh', '-s'], root, bin, readFileSync(join(APP, 'install.sh')), extra);
  const release = () => {
    sums = NAMES.map((n) => `${sha(BINARY)}  ${n}`).join('\n');
    bundle = '{"fake":"bundle"}\n';
  };

  test('a download whose provenance verifies is installed, checked with the release’s bundle and workflow', async () => {
    release();
    const { root, bin } = home();
    const fake = gh(root, 'ok');
    const r = await sh(root, bin, fake.env);
    expect(r.code).toBe(0);
    expect(r.out).toContain('Verified the build provenance of agentlab-local-');
    expect(existsSync(join(bin, 'agentlab-local'))).toBe(true);
    const verify = fake
      .calls()
      .split('\n')
      .find((l) => l.startsWith('attestation verify ') && !l.includes('--help'));
    expect(verify).toContain('--repo Radwan-Albahrani/agentlab');
    expect(verify).toContain('attestations.jsonl');
    expect(verify).toContain('--signer-workflow Radwan-Albahrani/agentlab/.github/workflows/local-release.yml');
  });

  test('a download whose provenance does not verify is refused and installs nothing', async () => {
    release();
    const { root, bin } = home();
    const r = await sh(root, bin, gh(root, 'fail').env);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("build provenance doesn't verify");
    expect(r.out).toContain('no matching attestation');
    expect(existsSync(join(bin, 'agentlab-local'))).toBe(false);
  });

  test('a release without its bundle is refused when gh could have checked it', async () => {
    release();
    bundle = undefined;
    const { root, bin } = home();
    const r = await sh(root, bin, gh(root, 'ok').env);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('attestations.jsonl');
    expect(existsSync(join(bin, 'agentlab-local'))).toBe(false);
  });

  test('without gh it warns and installs on the checksum alone', async () => {
    release();
    const { root, bin } = home();
    const r = await sh(root, bin, gh(root).env);
    expect(r.code).toBe(0);
    expect(r.out).toContain('no gh (GitHub CLI) found');
    expect(existsSync(join(bin, 'agentlab-local'))).toBe(true);
  });

  test('with a gh too old to verify it warns and installs on the checksum alone', async () => {
    release();
    const { root, bin } = home();
    const r = await sh(root, bin, gh(root, 'old').env);
    expect(r.code).toBe(0);
    expect(r.out).toContain('too old to check build provenance');
    expect(existsSync(join(bin, 'agentlab-local'))).toBe(true);
  });

  test('a bad checksum is refused before gh is asked', async () => {
    release();
    sums = NAMES.map((n) => `${sha('something else')}  ${n}`).join('\n');
    const { root, bin } = home();
    const fake = gh(root, 'ok');
    const r = await sh(root, bin, fake.env);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("checksum doesn't match");
    expect(fake.calls()).toBe('');
  });
});

// PowerShell runs on Linux too (CI's runners have it): the same checks for install.ps1
describe.skipIf(!Bun.which('pwsh'))('install.ps1', () => {
  const ps = (root: string, bin: string) =>
    install(['pwsh', '-NoProfile', '-NonInteractive', '-File', join(APP, 'install.ps1')], root, bin);

  test('with the hub’s command, it runs the program with those arguments', async () => {
    sums = NAMES.map((n) => `${sha(BINARY)}  ${n}`).join('\n');
    const { root, bin } = home();
    // the hub's command: the script made a script block and given the arguments
    const script = join(APP, 'install.ps1');
    const run = `& ([scriptblock]::Create((Get-Content -Raw '${script}'))) -Hub https://relay.example.com -Agent sara -Code ABCD-2345`;
    const r = await install(['pwsh', '-NoProfile', '-NonInteractive', '-Command', run], root, bin);
    expect(r.out).toContain(`Installed agentlab-local in ${bin}`);
    expect(r.out).toContain('--hub https://relay.example.com --agent sara --code ABCD-2345');
  });

  test('installs the download when its checksum matches', async () => {
    sums = NAMES.map((n) => `${sha(BINARY)}  ${n}`).join('\n');
    const { root, bin } = home();
    const r = await ps(root, bin);
    expect(r.out).toContain(`Installed agentlab-local in ${bin}`);
    expect(r.code).toBe(0);
    expect(readFileSync(join(bin, 'agentlab-local.exe'), 'utf8')).toBe(BINARY);
  });

  test('refuses a download whose checksum does not match, and installs nothing', async () => {
    sums = NAMES.map((n) => `${sha('something else').toUpperCase()}  ${n}`).join('\n');
    const { root, bin } = home();
    const r = await ps(root, bin);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("checksum doesn't match");
    expect(existsSync(join(bin, 'agentlab-local.exe'))).toBe(false);
  });

  describe('build provenance', () => {
    const release = () => {
      sums = NAMES.map((n) => `${sha(BINARY)}  ${n}`).join('\n');
      bundle = '{"fake":"bundle"}\n';
    };
    const withGh = (root: string, bin: string, extra: Record<string, string>) =>
      install(
        ['pwsh', '-NoProfile', '-NonInteractive', '-File', join(APP, 'install.ps1')],
        root,
        bin,
        undefined,
        extra,
      );

    test('a download whose provenance verifies is installed, checked with the release’s bundle and workflow', async () => {
      release();
      const { root, bin } = home();
      const fake = gh(root, 'ok');
      const r = await withGh(root, bin, fake.env);
      expect(r.code).toBe(0);
      expect(r.out).toContain('Verified the build provenance of agentlab-local-windows-x64.exe');
      const verify = fake
        .calls()
        .split('\n')
        .find((l) => l.startsWith('attestation verify ') && !l.includes('--help'));
      expect(verify).toContain('--repo Radwan-Albahrani/agentlab');
      expect(verify).toContain('attestations.jsonl');
      expect(verify).toContain('--signer-workflow Radwan-Albahrani/agentlab/.github/workflows/local-release.yml');
    });

    test('a download whose provenance does not verify is refused and installs nothing', async () => {
      release();
      const { root, bin } = home();
      const r = await withGh(root, bin, gh(root, 'fail').env);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain("build provenance doesn't verify");
      expect(r.out).toContain('no matching attestation');
      expect(existsSync(join(bin, 'agentlab-local.exe'))).toBe(false);
    });

    test('without gh, or with one too old, it warns and installs on the checksum alone', async () => {
      release();
      for (const mode of [undefined, 'old'] as const) {
        const { root, bin } = home();
        const r = await withGh(root, bin, gh(root, mode).env);
        expect(r.code).toBe(0);
        expect(r.out).toMatch(mode ? /too old to check build provenance/ : /no gh \(GitHub CLI\) found/);
        expect(existsSync(join(bin, 'agentlab-local.exe'))).toBe(true);
      }
    });
  });
});
