// The install scripts against a fake release served here: they install only a download whose SHA-256 matches the
// release's SHA256SUMS, then run it with the hub's arguments and ask nothing.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = join(import.meta.dir, '..', '..', '..', '..', 'apps', 'local');
const BINARY = '#!/bin/sh\necho fake agentlab-local "$@"\n';
const NAMES = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'windows-x64'].map(
  (t) => `agentlab-local-${t}${t.startsWith('windows') ? '.exe' : ''}`,
);
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

let sums = '';
let server: ReturnType<typeof Bun.serve>;
const roots: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (req) => {
      const name = new URL(req.url).pathname.slice(1);
      if (name === 'SHA256SUMS') return new Response(sums);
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
});

function home() {
  const root = mkdtempSync(join(tmpdir(), 'local-install-'));
  roots.push(root);
  return { root, bin: join(root, 'bin') };
}

// `script`: piped in, as `curl … | sh -s` does
async function install(command: string[], root: string, bin: string, script?: Buffer) {
  const proc = Bun.spawn(command, {
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: root,
      AGENTLAB_LOCAL_BASE: `http://127.0.0.1:${server.port}`,
      AGENTLAB_LOCAL_DIR: bin,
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
});
