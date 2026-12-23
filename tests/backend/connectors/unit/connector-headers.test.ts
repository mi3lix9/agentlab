// image/connector-headers: the Authorization header Claude Code and Codex ask for, from mcp-remote's sign-in file.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', '..', '..', '..', 'image', 'connector-headers');
const URL = 'https://mcp.example.com/mcp';
const FILE = `${createHash('md5').update(URL).digest('hex')}_tokens.json`;
const HOUR_MS = 3_600_000;

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'connector-headers-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const token = (value: string, expiresAt?: number): string =>
  JSON.stringify({ access_token: value, refresh_token: 'r', ...(expiresAt ? { expires_at: expiresAt } : {}) });

function signIn(text: string, version = 'v1'): string {
  const folder = join(home, '.mcp-auth', `mcp-remote-${version}`);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, FILE), text);
  return join(folder, FILE);
}

// A stand-in for mcp-remote: it says it ran, then does `body`.
function mcpRemote(body: string): string {
  const bin = join(home, '.bun', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'mcp-remote'), `#!/bin/sh\necho "$1 $BROWSER" > "${home}/ran"\n${body}\n`);
  chmodSync(join(bin, 'mcp-remote'), 0o755);
  return join(home, 'ran');
}

function headers(waitS = '1') {
  const env = { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: home, CONNECTOR_HEADERS_WAIT_S: waitS };
  const p = Bun.spawnSync(['sh', SCRIPT, URL], { env, cwd: home, timeout: 20_000 });
  return { code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() };
}

test('a token that lives, or that never expires, is printed and nothing is renewed', () => {
  const ran = mcpRemote('');
  signIn(token('live', Date.now() + HOUR_MS));
  expect(JSON.parse(headers().out)).toEqual({ Authorization: 'Bearer live' });
  signIn(token('forever'));
  expect(JSON.parse(headers().out)).toEqual({ Authorization: 'Bearer forever' });
  expect(existsSync(ran)).toBe(false);
});

test("the newest of several mcp-remote versions' sign-ins counts", () => {
  const old = signIn(token('old', Date.now() + HOUR_MS), 'v0');
  utimesSync(old, new Date(Date.now() - HOUR_MS), new Date(Date.now() - HOUR_MS));
  signIn(token('new', Date.now() + HOUR_MS));
  expect(JSON.parse(headers().out)).toEqual({ Authorization: 'Bearer new' });
});

test('a token that ran out is renewed through mcp-remote, with no browser, and the new one printed', () => {
  const file = signIn(token('old', Date.now() - 1000));
  const ran = mcpRemote(`printf '%s' '${token('renewed', Date.now() + HOUR_MS)}' > "${file}"`);
  expect(JSON.parse(headers('5').out)).toEqual({ Authorization: 'Bearer renewed' });
  expect(existsSync(ran)).toBe(true);
});

test('a renewal that fails, and a connector not signed in, print no header and fail', () => {
  expect(headers()).toMatchObject({ code: 1, out: '' });
  mcpRemote('exit 1');
  signIn(token('old', Date.now() - 1000));
  const failed = headers();
  expect(failed).toMatchObject({ code: 1, out: '' });
  expect(failed.err).toContain('could not be renewed');
  expect(failed.err).not.toContain('old');
});
