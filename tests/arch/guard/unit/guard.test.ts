import { expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ranOnHost = (globalThis as unknown as Record<string, string[]>)['__agentlabRanOnHost'] ?? [];

// None of these starts: the guard throws before the program is looked up, and fails the file that ran it unless the
// code swallowed the throw (what this test then empties).
test('a test that runs a host program fails loudly instead of reaching the host', () => {
  const commands = [
    ['systemctl', 'is-active', 'ssh'],
    ['sudo', 'docker', 'ps'],
    ['/usr/bin/journalctl'],
    ['powershell.exe'],
  ];
  for (const cmd of commands) expect(() => Bun.spawnSync(cmd)).toThrow('test guard');
  expect(() => Bun.spawn(['systemd-run', '--help'])).toThrow('test guard');
  expect(() => Bun.spawn({ cmd: ['wsl', '--status'] })).toThrow('test guard');
  expect(ranOnHost).toHaveLength(6);
  ranOnHost.length = 0;
});

test('other programs run, and so does a fake host program the test put first on PATH', () => {
  expect(Bun.spawnSync(['true']).exitCode).toBe(0);
  const dir = mkdtempSync(join(tmpdir(), 'guard-'));
  try {
    writeFileSync(join(dir, 'docker'), '#!/bin/sh\necho fake\n');
    chmodSync(join(dir, 'docker'), 0o755);
    const ran = Bun.spawnSync(['docker'], { env: { ...process.env, PATH: `${dir}:${process.env['PATH']}` } });
    expect(ran.stdout.toString().trim()).toBe('fake');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a command that is given no cluster.toml does not find the real one', () => {
  expect(process.env['AGENTLAB_CONFIG']).not.toBe('/etc/agentlab/cluster.toml');
});
