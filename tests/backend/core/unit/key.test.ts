// The link key an agent lets the Docket service in with: the one agentctl wrote, and nobody without one.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keyMatches } from '#backend/src/core/key.ts';

const dir = mkdtempSync(join(tmpdir(), 'link-key-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('keyMatches', () => {
  test('lets in the key in the file, newline and all', () => {
    const file = join(dir, 'key');
    writeFileSync(file, 'k-sara\n');
    expect(keyMatches(file, 'k-sara')).toBe(true);
    expect(keyMatches(file, 'k-omar')).toBe(false);
  });

  test('lets nobody in without a key file, or with an empty one', () => {
    const empty = join(dir, 'empty');
    writeFileSync(empty, '\n');
    expect(keyMatches(join(dir, 'missing'), '')).toBe(false);
    expect(keyMatches(empty, '')).toBe(false);
  });
});
