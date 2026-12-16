import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { appendLineEffect, trimLinesEffect, writeFileAtomicEffect } from '#packages/platform/src/files/index.ts';
import * as fs from '#packages/platform/src/files/fs.ts';
import { edge } from '#packages/platform/src/io/edge.ts';
import { FetchError, FsError } from '#packages/platform/src/io/errors.ts';
import { request } from '#packages/platform/src/io/http.ts';
import { after, every, pause } from '#packages/platform/src/io/time.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'io-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('a failed file operation is a FsError naming what was done, and the edge throws the error that caused it', () => {
  const missing = join(dir, 'gone', 'x.txt');
  const failure = Effect.runSync(Effect.flip(fs.writeFile(missing, 'x')));
  expect(failure).toBeInstanceOf(FsError);
  expect(failure._tag).toBe('FsError');
  expect(failure.message).toContain(`write ${missing}`);
  let thrown: unknown;
  try {
    edge.sync(fs.writeFile(missing, 'x'));
  } catch (error) {
    thrown = error;
  }
  expect((thrown as NodeJS.ErrnoException).code).toBe('ENOENT');
  expect(thrown).not.toBeInstanceOf(FsError);
});

test('the file operations make a folder, write a readable file, copy, rename and remove', () => {
  const folder = join(dir, 'a', 'b');
  edge.sync(fs.mkdir(folder, { recursive: true }));
  const file = join(folder, 'one.txt');
  edge.sync(fs.writeReadable(file, 'one'));
  expect(statSync(file).mode & 0o777).toBe(0o644);
  edge.sync(fs.copyFile(file, join(folder, 'two.txt')));
  edge.sync(fs.rename(join(folder, 'two.txt'), join(folder, 'three.txt')));
  expect(readFileSync(join(folder, 'three.txt'), 'utf8')).toBe('one');
  edge.sync(fs.rm(join(dir, 'a'), { recursive: true, force: true }));
  expect(() => statSync(folder)).toThrow();
});

test('an atomic write, a locked append and a trim run as Effects, the lock gone after each', () => {
  const log = join(dir, 'log.txt');
  Effect.runSync(appendLineEffect(log, 'a'));
  Effect.runSync(appendLineEffect(log, 'b'));
  Effect.runSync(appendLineEffect(log, 'c'));
  Effect.runSync(trimLinesEffect(log, 2, 2));
  expect(readFileSync(log, 'utf8')).toBe('b\nc\n');
  expect(() => statSync(`${log}.lock`)).toThrow();
  const failure = Effect.runSync(Effect.flip(writeFileAtomicEffect(join(dir, 'gone', 'x'), 'x')));
  expect(failure._tag).toBe('FsError');
});

test('a request that cannot connect is a FetchError carrying its url', async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response('') });
  const url = `http://127.0.0.1:${server.port}/`;
  await server.stop(true);
  const failure = await Effect.runPromise(Effect.flip(request(url)));
  expect(failure).toBeInstanceOf(FetchError);
  expect(failure.url).toBe(url);
});

test('a timer runs once after its time and never after it is cancelled', async () => {
  const ran: string[] = [];
  after(5, () => ran.push('kept'));
  after(5, () => ran.push('cancelled')).cancel();
  await pause(40);
  expect(ran).toEqual(['kept']);
});

test('an interval ticks until it is cancelled', async () => {
  let ticks = 0;
  const timer = every(5, () => {
    ticks++;
  });
  await pause(60);
  timer.cancel();
  const stopped = ticks;
  expect(stopped).toBeGreaterThan(1);
  await pause(40);
  expect(ticks).toBe(stopped);
});
