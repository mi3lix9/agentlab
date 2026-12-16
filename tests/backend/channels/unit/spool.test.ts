// A companion's spool folder as the service reads and writes it: only through handles that are inside the folder, so
// no link the companion makes (or swaps in) hands over or overwrites a file of the service's.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { ChannelsSpoolService, type SpoolFolder } from '#backend/src/features/channels/spool.service.ts';
import { STAGING, STAGING_KEPT_MS } from '#backend/src/features/channels/utils/spool.ts';

const files = Effect.runSync(ChannelsSpoolService.make);
const base = mkdtempSync(join(tmpdir(), 'spool-'));
let dir = '';
let spool: SpoolFolder;
let secret = '';

beforeEach(() => {
  dir = mkdtempSync(join(base, 'case-'));
  mkdirSync(join(dir, 'service'));
  secret = join(dir, 'service', 'secret.key');
  writeFileSync(secret, 'the service key');
  mkdirSync(join(dir, 'leafy', 'notes'), { recursive: true });
  writeFileSync(join(dir, 'leafy', 'notes', 'a.txt'), 'mine');
  spool = files.open(join(dir, 'leafy'));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const text = (b: Uint8Array | null): string | null => (b ? new TextDecoder().decode(b) : null);

describe('reading', () => {
  test('a file in the folder, also through a link that stays inside it', () => {
    symlinkSync(join(dir, 'leafy', 'notes'), join(dir, 'leafy', 'also'));
    expect(text(spool.read('notes/a.txt'))).toBe('mine');
    expect(text(spool.read('also/a.txt'))).toBe('mine');
  });

  test('never a file outside it: by name, by a link to it, or by a link to its folder', () => {
    symlinkSync(secret, join(dir, 'leafy', 'key'));
    symlinkSync(join(dir, 'service'), join(dir, 'leafy', 'up'));
    for (const path of ['../service/secret.key', 'key', 'up/secret.key', secret, '', '.']) {
      expect([path, spool.read(path)]).toEqual([path, null]);
    }
  });

  test('never a folder or a pipe (whose open would wait)', () => {
    execFileSync('mkfifo', [join(dir, 'leafy', 'pipe')]);
    expect(spool.read('notes')).toBeNull();
    expect(spool.read('pipe')).toBeNull();
  });
});

describe('writing', () => {
  test('a file into a folder made for it, and over one of the same name', () => {
    expect(spool.write('in/today', 'got.txt', bytes('one'))).toBe('in/today/got.txt');
    expect(spool.write('in/today', 'got.txt', bytes('two'))).toBe('in/today/got.txt');
    expect(readFileSync(join(dir, 'leafy', 'in', 'today', 'got.txt'), 'utf8')).toBe('two');
    expect(lstatSync(join(dir, 'leafy', 'in', 'today', 'got.txt')).mode & 0o777).toBe(0o644);
  });

  test('never into a folder that is a link out of it, nor through a link of the same name', () => {
    symlinkSync(join(dir, 'service'), join(dir, 'leafy', 'up'));
    expect(spool.write('up', 'secret.key', bytes('overwritten'))).toBeNull();
    expect(spool.write('up/deeper', 'x', bytes('x'))).toBeNull();
    expect(spool.write('../service', 'secret.key', bytes('overwritten'))).toBeNull();
    symlinkSync(secret, join(dir, 'leafy', 'notes', 'b.txt'));
    expect(spool.write('notes', 'b.txt', bytes('overwritten'))).toBeNull();
    expect(readFileSync(secret, 'utf8')).toBe('the service key');
    expect(() => lstatSync(join(dir, 'service', 'deeper'))).toThrow();
  });

  test("a name is a file's name, never a path", () => {
    expect(spool.write('notes', '../../service/secret.key', bytes('overwritten'))).toBe('notes/secret.key');
    expect(readFileSync(secret, 'utf8')).toBe('the service key');
  });
});

describe('staging copies left over', () => {
  test('at start all go; later only those an hour old, so a send still going keeps its copies', () => {
    const spool = join(dir, 'spool');
    const staging = join(spool, STAGING);
    for (const name of ['old-1', 'new-1']) {
      mkdirSync(join(staging, name), { recursive: true });
      writeFileSync(join(staging, name, 'report.txt'), 'x');
    }
    const hourAgo = (Date.now() - STAGING_KEPT_MS - 1000) / 1000;
    utimesSync(join(staging, 'old-1'), hourAgo, hourAgo);
    expect(files.clearStaging(spool, STAGING_KEPT_MS)).toEqual(['old-1']);
    expect(readdirSync(staging)).toEqual(['new-1']);
    expect(files.clearStaging(spool, 0)).toEqual(['new-1']);
    expect(readdirSync(staging)).toEqual([]);
    expect(files.clearStaging(join(dir, 'none'), 0)).toEqual([]); // no staging folder yet
  });
});
