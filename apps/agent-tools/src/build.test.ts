import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, BUN, COMMANDS } from './build.ts';

let out = '';
beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'bundles-'));
  await build(out);
}, 60_000);
afterAll(() => {
  rmSync(out, { recursive: true, force: true });
});

test('every command is one executable bundle run by the Bun the image carries', () => {
  expect(COMMANDS).toEqual([
    'agent-config',
    'agent-git-worktree',
    'agent-shim-sync',
    'agent-t3',
    'agent-throttle-run',
    'agent-worker',
    'agentlab',
    'browser-mcp-lazy',
    'companion',
    'docker-on-demand',
    'docket-mcp',
  ]);
  for (const command of COMMANDS) {
    const path = join(out, command);
    expect(statSync(path).mode & 0o111).not.toBe(0);
    expect(readFileSync(path, 'utf8').startsWith(`#!${BUN}\n`)).toBe(true);
  }
});

test('a bundle runs on its own, without the workspace', () => {
  const missing = join(out, 'no-home');
  const t3 = Bun.spawnSync([process.execPath, join(out, 'agent-t3'), 'busy'], {
    env: { ...process.env, HOME: missing },
    cwd: out,
  });
  expect(t3.exitCode).toBe(0);
  expect(t3.stdout.toString()).toBe('false\n'); // no T3 database yet: no chat is busy
  const usage = Bun.spawnSync([process.execPath, join(out, 'companion'), 'frobnicate'], { cwd: out });
  expect(usage.exitCode).toBe(2);
  expect(usage.stderr.toString()).toContain('companion list');
  const config = Bun.spawnSync([process.execPath, join(out, 'agent-config')], { cwd: out });
  expect(config.exitCode).toBe(2);
});
