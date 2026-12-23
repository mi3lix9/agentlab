// The outbox files of finished work: gone once nothing changed for the owner's days, never a running task's, and a link
// inside a folder is never followed out of the outbox.
import { fresh, setSettings } from '#tests/backend/support/companion/harness.ts';
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMP, FILES, config } from '#tests/backend/support/companion/env.ts';
import { SCHEDULES } from '#backend/src/features/companions/utils/pass.ts';
import { pruneOutbox } from '#backend/src/features/companions/utils/retention.ts';

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2030, 0, 1);
const OUTBOX = join(FILES, 'outbox');

const elsewhere = mkdtempSync(join(tmpdir(), 'outbox-retention-'));
afterAll(() => {
  rmSync(elsewhere, { recursive: true, force: true });
});

beforeEach(async () => {
  await fresh();
  rmSync(OUTBOX, { recursive: true, force: true });
  mkdirSync(OUTBOX, { recursive: true });
  COMP.db.$client.run('delete from tasks');
});

// A folder with a file in it, its newest change `days` ago.
function folder(name: string, days: number): string {
  const dir = join(OUTBOX, name);
  mkdirSync(join(dir, 'logs'), { recursive: true });
  writeFileSync(join(dir, 'logs', 'qa.log'), 'x'.repeat(1000));
  const at = new Date(NOW - days * DAY);
  utimesSync(join(dir, 'logs', 'qa.log'), at, at);
  utimesSync(join(dir, 'logs'), at, at);
  utimesSync(dir, at, at);
  return dir;
}

// A task or review row naming `outbox` in this status.
function task(id: string, status: string, outbox: string): void {
  COMP.db.$client
    .query('insert into tasks (id, thread_id, status, outbox, created_ms, updated_ms) values (?, ?, ?, ?, 0, 0)')
    .run(id, `thread-${id}`, status, outbox);
}

test('a finished task or review past the period is removed, in each finished state', () => {
  for (const [i, status] of ['done', 'failed', 'stopped'].entries()) {
    task(`t${i}`, status, `old-${status}`);
    folder(`old-${status}`, 9);
  }
  task('r', 'done', 'review-acme-app-7-1893456000');
  folder('review-acme-app-7-1893456000', 9);
  expect(pruneOutbox(NOW)).toBe(4);
  expect(existsSync(join(OUTBOX, 'old-done'))).toBe(false);
  expect(existsSync(join(OUTBOX, 'old-failed'))).toBe(false);
  expect(existsSync(join(OUTBOX, 'old-stopped'))).toBe(false);
  expect(existsSync(join(OUTBOX, 'review-acme-app-7-1893456000'))).toBe(false);
});

test('a finished task within the period stays, and a late change in an old folder keeps it', () => {
  task('t1', 'done', 'fresh');
  folder('fresh', 3);
  task('t2', 'done', 'touched');
  const touched = folder('touched', 30);
  const at = new Date(NOW - DAY);
  writeFileSync(join(touched, 'logs', 'late.png'), 'x');
  utimesSync(join(touched, 'logs', 'late.png'), at, at);
  expect(pruneOutbox(NOW)).toBe(0);
  expect(existsSync(join(OUTBOX, 'fresh'))).toBe(true);
  expect(existsSync(join(OUTBOX, 'touched'))).toBe(true);
});

test('a running task keeps its folder however old', () => {
  for (const status of ['working', 'waiting', 'paused']) {
    task(status, status, `running-${status}`);
    folder(`running-${status}`, 400);
  }
  expect(pruneOutbox(NOW)).toBe(0);
  for (const status of ['working', 'waiting', 'paused'])
    expect(existsSync(join(OUTBOX, `running-${status}`))).toBe(true);
});

test('a folder no task names goes once it is past the period, and stays before', () => {
  folder('5551234-1700000000', 20);
  folder('5551234-1900000000', 2);
  expect(pruneOutbox(NOW)).toBe(1);
  expect(existsSync(join(OUTBOX, '5551234-1700000000'))).toBe(false);
  expect(existsSync(join(OUTBOX, '5551234-1900000000'))).toBe(true);
});

test('a link inside a folder is removed as a link, never followed to what it points at', () => {
  const outside = join(elsewhere, 'precious');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep');
  const old = new Date(NOW - 30 * DAY);
  utimesSync(join(outside, 'keep.txt'), old, old);
  utimesSync(outside, old, old);
  task('t1', 'done', 'linked');
  const dir = folder('linked', 20);
  symlinkSync(outside, join(dir, 'out'));
  symlinkSync(join(outside, 'keep.txt'), join(dir, 'out.txt'));
  expect(pruneOutbox(NOW)).toBe(1);
  expect(existsSync(dir)).toBe(false);
  expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
});

test('a link in the outbox itself is skipped, whatever it points at', () => {
  const outside = join(elsewhere, 'sibling');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep');
  const old = new Date(NOW - 30 * DAY);
  utimesSync(join(outside, 'keep.txt'), old, old);
  utimesSync(outside, old, old);
  symlinkSync(outside, join(OUTBOX, 'escape'));
  expect(pruneOutbox(NOW)).toBe(0);
  expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
});

test('the setting picks the days, a bad value falls back to a week, and the step runs with the history one', () => {
  task('t1', 'done', 'ten-days');
  folder('ten-days', 10);
  setSettings({ outbox_keep: '14' });
  expect(config.outboxKeepDays()).toBe(14);
  expect(pruneOutbox(NOW)).toBe(0);
  setSettings({ outbox_keep: 'bogus' });
  expect(config.outboxKeepDays()).toBe(7);
  expect(pruneOutbox(NOW)).toBe(1);
  expect(SCHEDULES.history.everyMs).toBe(DAY);
});

test('no outbox folder yet is fine', () => {
  rmSync(OUTBOX, { recursive: true, force: true });
  expect(pruneOutbox(NOW)).toBe(0);
});
