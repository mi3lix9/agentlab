import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHECKS, liveHolds, pinsAt, reached } from '#packages/platform/src/releases/held.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tree(): string {
  const root = mkdtempSync(join(tmpdir(), 'held-'));
  dirs.push(root);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { 'oxlint-tsgolint': '7.0.2009' } }));
  mkdirSync(join(root, 'apps', 'hub'), { recursive: true });
  writeFileSync(join(root, 'apps', 'hub', 'package.json'), JSON.stringify({ dependencies: { zod: '4.6.7' } }));
  writeFileSync(join(root, '.bun-version'), '1.4.5\n');
  writeFileSync(
    join(root, 'versions.json'),
    JSON.stringify({ images: { bark: 'finab/bark-server:v2.4.0' }, builds: { git: '2.56.1' } }),
  );
  return root;
}

const hold = (version: string, checks = CHECKS) => ({
  version,
  check: 'test',
  log: 'red',
  at: 1,
  checks,
});

describe('holds', () => {
  test('every pin of a tree by its hold key', () => {
    expect(Object.fromEntries(pinsAt(tree()))).toEqual({
      'npm:oxlint-tsgolint': '7.0.2009',
      'npm:zod': '4.6.7',
      'bun:bun': '1.4.5',
      'image:bark': 'finab/bark-server:v2.4.0',
      'build:git': '2.56.1',
    });
    expect(pinsAt(join(tmpdir(), 'held-missing')).size).toBe(0);
  });

  test('a version the tree already has, or passed, is reached; one past it is not', () => {
    expect(reached('npm:zod', '4.6.7', '4.6.7')).toBe(true);
    expect(reached('npm:zod', '4.7.0', '4.6.7')).toBe(true);
    expect(reached('npm:zod', '4.6.7', '4.7.0')).toBe(false);
    expect(reached('image:bark', 'finab/bark-server:v2.4.0', 'finab/bark-server:v2.4.0@sha256:ab')).toBe(true);
    expect(reached('image:bark', 'finab/bark-server:v2.4.0', 'finab/bark-server:v2.3.9')).toBe(true);
    expect(reached('image:bark', 'finab/bark-server:v2.3.9', 'finab/bark-server:v2.4.0')).toBe(false);
    expect(reached('image:fb', 'gtstef/filebrowser:2.1.0-stable', 'gtstef/filebrowser:2.2.0-stable')).toBe(false);
    expect(reached('build:git', 'edge', '2.56.1')).toBe(false);
  });

  test('a hold counts only while the tree lacks its version and these checks made it', () => {
    const live = liveHolds(
      {
        'npm:oxlint-tsgolint': hold('7.0.2009'), // main took it another way
        'npm:zod': hold('4.7.0'),
        'image:bark': hold('finab/bark-server:v2.3.9'), // passed already
        'build:git': hold('2.57.0', CHECKS - 1), // older checks
        'npm:gone': hold('1.0.0'), // no longer a dependency: nothing reached it
      },
      tree(),
    );
    expect(Object.keys(live).sort()).toEqual(['npm:gone', 'npm:zod']);
    expect(liveHolds('not holds', tree())).toEqual({});
    expect(liveHolds(undefined, tree())).toEqual({});
  });
});
