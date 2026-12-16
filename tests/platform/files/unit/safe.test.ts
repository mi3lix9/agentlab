import { afterAll, expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_DEPTH, SafeFolder } from '#packages/platform/src/files/safe.ts';

const root = mkdtempSync(join(tmpdir(), 'safe-'));
const me = process.getuid?.() ?? 0;
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function home(): string {
  return mkdtempSync(join(root, 'home-'));
}

test('a write replaces a planted symlink instead of following it', () => {
  const h = home();
  const secret = join(h, 'host-file');
  writeFileSync(secret, 'keep');
  using f = new SafeFolder(h, 'box', { create: true, uid: me });
  symlinkSync(secret, join(h, 'box', 'status.json'));
  f.write('status.json', 'new', { uid: me });
  expect(readFileSync(secret, 'utf8')).toBe('keep');
  expect(lstatSync(join(h, 'box', 'status.json')).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(h, 'box', 'status.json'), 'utf8')).toBe('new');
});

test('a read refuses symlinks and FIFOs, and reads regular files', () => {
  const h = home();
  using f = new SafeFolder(h, 'box', { create: true, uid: me });
  symlinkSync('/etc/hostname', join(h, 'box', 'link'));
  expect(Bun.spawnSync(['mkfifo', join(h, 'box', 'pipe')]).exitCode).toBe(0);
  writeFileSync(join(h, 'box', 'real.json'), '{"a": 1}');
  expect(f.read('link')).toBeUndefined();
  expect(f.read('pipe')).toBeUndefined();
  expect(f.readJson('real.json')).toEqual({ a: 1 });
  expect(f.isFile('link')).toBe(false);
  expect(f.isFile('real.json')).toBe(true);
  expect(f.names('.json')).toEqual(['real.json']);
});

test('.. is refused, and so is a folder that is a link', () => {
  const h = home();
  expect(() => new SafeFolder(h, '../x', { create: true })).toThrow('bad path part');
  mkdirSync(join(h, '.local'));
  const outside = mkdtempSync(join(root, 'outside-'));
  symlinkSync(outside, join(h, '.local', 'state'));
  expect(() => new SafeFolder(h, '.local/state/spool', { create: true, uid: me })).toThrow();
  expect(existsSync(join(outside, 'spool'))).toBe(false);
});

test('new folders and files get the owner and mode asked for; remove leaves folders alone', () => {
  const h = home();
  using f = new SafeFolder(h, 'a/b', { create: true, uid: me });
  f.write('secret.txt', 'v\n', { uid: me, mode: 0o600 });
  expect(statSync(join(h, 'a/b/secret.txt')).mode & 0o777).toBe(0o600);
  expect(statSync(join(h, 'a/b')).uid).toBe(me);
  mkdirSync(join(h, 'a/b/dir'));
  f.remove('dir');
  f.remove('missing');
  f.remove('secret.txt');
  expect(f.exists('secret.txt')).toBe(false);
  expect(f.exists('dir')).toBe(true);
});

test('removeTree removes a link inside the tree instead of following it', () => {
  const h = home();
  const outside = join(h, 'outside');
  mkdirSync(join(outside, 'deep'), { recursive: true });
  writeFileSync(join(outside, 'deep', 'keep'), 'keep');
  mkdirSync(join(h, 'box', 'tree', 'sub'), { recursive: true });
  writeFileSync(join(h, 'box', 'tree', 'sub', 'file'), 'x'.repeat(5000));
  symlinkSync(outside, join(h, 'box', 'tree', 'sub', 'out'));
  using f = new SafeFolder(h, 'box');
  expect(f.removeTree('tree')).toBeGreaterThan(0);
  expect(existsSync(join(h, 'box', 'tree'))).toBe(false);
  expect(readFileSync(join(outside, 'deep', 'keep'), 'utf8')).toBe('keep');
  symlinkSync(outside, join(h, 'box', 'link'));
  f.removeTree('link'); // the link itself goes
  expect(existsSync(join(h, 'box', 'link'))).toBe(false);
  expect(existsSync(join(outside, 'deep', 'keep'))).toBe(true);
});

test('chownTree changes what is in the tree and skips links', () => {
  const h = home();
  const outside = join(h, 'outside');
  mkdirSync(join(outside, 'a'), { recursive: true });
  writeFileSync(join(outside, 'a', 'f'), 'x');
  mkdirSync(join(h, 'box', 'sub'), { recursive: true });
  writeFileSync(join(h, 'box', 'sub', 'f'), 'x');
  symlinkSync(outside, join(h, 'box', 'out'));
  symlinkSync(join(outside, 'a', 'f'), join(h, 'box', 'sub', 'g'));
  using f = new SafeFolder(h, 'box');
  expect(f.chownTree(me)).toBe(3); // box, box/sub, box/sub/f
});

test('makeFolder and a folder below an open one never go through a link', () => {
  const h = home();
  const outside = join(h, 'outside');
  mkdirSync(outside);
  mkdirSync(join(h, 'box'));
  symlinkSync(outside, join(h, 'box', 'spool'));
  using f = new SafeFolder(h, 'box');
  expect(() => {
    f.makeFolder('spool', me, me, 0o2770);
  }).toThrow();
  expect(() => f.folder('spool')).toThrow();
  expect(statSync(outside).mode & 0o7777).not.toBe(0o2770);
  f.makeFolder('real', me, me, 0o2770);
  expect(statSync(join(h, 'box', 'real')).mode & 0o7777).toBe(0o2770);
  using real = f.folder('real');
  expect(real.stat().ino).toBe(statSync(join(h, 'box', 'real')).ino);
});

test('copyTo copies only a regular file, never one a link points to', () => {
  const h = home();
  writeFileSync(join(h, 'secret'), 'host');
  mkdirSync(join(h, 'box'));
  writeFileSync(join(h, 'box', 'dump.rdb'), 'queue');
  symlinkSync(join(h, 'secret'), join(h, 'box', 'linked.rdb'));
  using f = new SafeFolder(h, 'box');
  expect(f.copyTo('linked.rdb', join(h, 'out1'))).toBe(false);
  expect(existsSync(join(h, 'out1'))).toBe(false);
  expect(f.copyTo('dump.rdb', join(h, 'out2'))).toBe(true);
  expect(readFileSync(join(h, 'out2'), 'utf8')).toBe('queue');
});

test('copyFrom replaces a planted link instead of writing through it', () => {
  const h = home();
  writeFileSync(join(h, 'secret'), 'keep');
  writeFileSync(join(h, 'backup'), 'restored');
  mkdirSync(join(h, 'box'));
  symlinkSync(join(h, 'secret'), join(h, 'box', 'state.sqlite'));
  using f = new SafeFolder(h, 'box');
  f.copyFrom('state.sqlite', join(h, 'backup'), { uid: me });
  expect(readFileSync(join(h, 'secret'), 'utf8')).toBe('keep');
  expect(lstatSync(join(h, 'box', 'state.sqlite')).isFile()).toBe(true);
  expect(readFileSync(join(h, 'box', 'state.sqlite'), 'utf8')).toBe('restored');
});

test('walks stop at MAX_DEPTH: a deep tree is removed down to there, without running out of folders', () => {
  const h = home();
  let deep = join(h, 'box', 'tree');
  for (let i = 0; i < MAX_DEPTH + 5; i++) deep = join(deep, 'd');
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(h, 'box', 'tree', 'top'), 'x'.repeat(5000));
  using f = new SafeFolder(h, 'box');
  expect(f.removeTree('tree')).toBeGreaterThan(0);
  expect(existsSync(join(h, 'box', 'tree', 'top'))).toBe(false);
  expect(existsSync(join(h, 'box', 'tree', 'd'))).toBe(true); // what lies past the limit is left
  expect(f.chownTree(me)).toBe(MAX_DEPTH);
});
