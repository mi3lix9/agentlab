// What status, show and uninstall say about what they found.
import { describe, expect, test } from 'bun:test';
import type { Config } from '#local/src/core/utils/config.ts';
import type { Running } from '#local/src/core/utils/running.ts';
import { binaryOf, removed, windowsRemoval } from '#local/src/features/status/utils/removal.ts';
import { shownLines, since, statusLines, type Report } from '#local/src/features/status/utils/report.ts';

type SetUp = Extract<Report, { kind: 'set-up' }>;

const config: Config = {
  version: 2,
  name: 'laptop',
  level: 'files',
  folders: ['/x'],
  port: 8000,
  token: 'ab'.repeat(32),
  hub: 'https://relay.example.com',
  id: '0123456789abcdef',
};

const running = (over: Partial<Running> = {}): Running => ({
  pid: 42,
  startedAt: 0,
  phase: 'up',
  address: 'https://relay.example.com/local/0123456789abcdef/mcp',
  tunnel: 'https://t.trycloudflare.com',
  error: '',
  check: { ok: true, why: '', at: 60_000 },
  ...over,
});

describe('status', () => {
  test('says how long things took in the biggest unit that fits', () => {
    expect(since(0, 5_000)).toBe('5 s');
    expect(since(0, 5 * 60_000)).toBe('5 min');
    expect(since(0, (3 * 60 + 7) * 60_000)).toBe('3 h 7 min');
    expect(since(0, 3 * 24 * 3_600_000)).toBe('3 days');
  });

  test('says when nothing is set up, nothing is paired, or it is stopped', () => {
    expect(statusLines({ kind: 'not-set-up' })).toEqual([
      'Not set up yet: run the command from the hub’s “Connect your computer” sheet.',
    ]);
    const base = { kind: 'set-up', running: undefined, lines: [], logFile: '/log' } satisfies Omit<SetUp, 'config'>;
    expect(statusLines({ ...base, config: { ...config, hub: '', id: '' } })).toEqual([
      'Not paired with a hub yet: run the command from the hub’s sheet.',
    ]);
    expect(statusLines({ ...base, config })).toEqual(['Stopped. agentlab-local starts it.']);
  });

  test('says how it runs, its last check and the end of its log', () => {
    const report: SetUp = { kind: 'set-up', config, running: running(), lines: ['a', 'b'], logFile: '/log' };
    expect(statusLines(report, 120_000)).toEqual([
      'Running for 2 min · process 42 · https://relay.example.com/local/0123456789abcdef/mcp · last check 1 min ago: works',
      'Log: /log\na\nb',
    ]);
    const failed = running({
      phase: 'failed',
      error: 'refused',
      check: { ok: false, why: 'nothing answers', at: 60_000 },
    });
    expect(statusLines({ ...report, running: failed, lines: [] }, 120_000)).toEqual([
      'Running for 2 min · process 42 · https://relay.example.com/local/0123456789abcdef/mcp · last check 1 min ago failed: nothing answers · refused',
    ]);
  });

  test('show gives the address and token, and says when it is not running', () => {
    expect(shownLines({ kind: 'paired', address: 'https://a/mcp', token: 'T', running: true })).toEqual([
      'Connector address',
      'https://a/mcp',
      '',
      'Token',
      'T',
    ]);
    expect(shownLines({ kind: 'paired', address: 'https://a/mcp', token: 'T', running: false }).at(-1)).toBe(
      '\nIt isn’t running now: agentlab-local starts it.',
    );
    expect(shownLines({ kind: 'not-paired' })).toEqual([
      'Not paired with a hub yet: run the command from the hub’s sheet.',
    ]);
  });
});

describe('uninstall', () => {
  test('removes this program only when it is a binary, not Bun running the source', () => {
    expect(binaryOf(['/home/sara/.local/bin/agentlab-local'])).toBe('/home/sara/.local/bin/agentlab-local');
    expect(binaryOf(['/usr/bin/bun', '/src/main.ts'])).toBeUndefined();
    expect(binaryOf(['/usr/bin/bun.exe'])).toBeUndefined();
    expect(binaryOf([])).toBeUndefined();
  });

  test('a Windows binary is deleted by a detached shell once this program has exited', () => {
    expect(windowsRemoval('C:\\a b\\agentlab-local.exe')).toEqual([
      'cmd.exe',
      '/d',
      '/c',
      'ping -n 3 127.0.0.1 >nul & del /f /q "C:\\a b\\agentlab-local.exe"',
    ]);
    expect(removed('/cfg', '/bin/x')).toBe('Removed the background service, your setup in /cfg and /bin/x.');
    expect(removed('/cfg', undefined)).toBe('Removed the background service, your setup in /cfg.');
  });
});
