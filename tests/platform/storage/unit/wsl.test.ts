import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMPACT_AFTER, compactRequest, writeCompactRequest } from '#packages/platform/src/storage/wsl.ts';

const dir = mkdtempSync(join(tmpdir(), 'storage-wsl-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('the request is one line the boot task logs as its reason', () => {
  const at = new Date('2026-12-08T10:00:00Z');
  expect(compactRequest(12 * 2 ** 30, 'the cleanup', at)).toBe('2026-12-08T10:00:00.000Z the cleanup freed 12.0 GiB\n');
});

test('only a big cleanup on WSL writes it', () => {
  const path = join(dir, 'agentlab', 'compact.request');
  expect(writeCompactRequest(COMPACT_AFTER, 'x', path, false)).toBe(false);
  expect(writeCompactRequest(COMPACT_AFTER - 1, 'x', path, true)).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(writeCompactRequest(COMPACT_AFTER, 'the cleanup', path, true)).toBe(true);
  expect(readFileSync(path, 'utf8')).toEndWith(' the cleanup freed 10.0 GiB\n');
});
