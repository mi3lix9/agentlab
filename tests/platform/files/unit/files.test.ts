import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { readJson, replaceLink, writeJsonAtomic, writeSecret } from '#packages/platform/src/files/index.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'files-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('a secret is 0600 with one trailing newline, and no temporary file is left', () => {
  const path = join(dir, 'bot-token.txt');
  writeSecret(path, '  xoxb-1  \n');
  expect(readFileSync(path, 'utf8')).toBe('xoxb-1\n');
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(dir)).toEqual(['bot-token.txt']);
});

test('JSON round trip through a schema; missing is undefined; a wrong shape is an error', () => {
  const path = join(dir, 'state.json');
  const Shape = z.object({ n: z.number() });
  expect(readJson(path, Shape)).toBeUndefined();
  writeJsonAtomic(path, { n: 1 });
  expect(readJson(path, Shape)).toEqual({ n: 1 });
  writeFileSync(path, '{"n": "one"}');
  expect(() => readJson(path, Shape)).toThrow();
});

test('a link is created, then swapped to a new target, with no temporary link left', () => {
  const path = join(dir, 'tool');
  replaceLink('/opt/tool/1/bin', path);
  expect(readlinkSync(path)).toBe('/opt/tool/1/bin');
  replaceLink('/opt/tool/2/bin', path);
  expect(readlinkSync(path)).toBe('/opt/tool/2/bin');
  expect(readdirSync(dir)).toEqual(['tool']);
});
