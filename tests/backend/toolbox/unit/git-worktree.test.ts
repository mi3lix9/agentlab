import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Effect } from 'effect';
import { ToolboxWorktreeService } from '#backend/src/features/toolbox/worktree.service.ts';
import { KEPT, type Options } from '#backend/src/features/toolbox/utils/worktree.ts';

const main = (argv: readonly string[], opts: Options): number =>
  Effect.runSync(Effect.flatMap(ToolboxWorktreeService.make(opts), (s) => s.run(argv)));

const GIT = Bun.which('git');
const IMAGE = join(import.meta.dir, '..', '..', '..', '..', 'image');
const ENV = { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@x', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@x' };

let tmp = '';
let repo = '';
let errors: string[] = [];
let later: string[] = [];

function git(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync([GIT ?? 'git', ...args], { cwd, env: { ...process.env, ...ENV }, stderr: 'pipe' });
  if (p.exitCode) throw new Error(`git ${args.join(' ')}: ${p.stderr.toString()}`);
  return p.stdout.toString();
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function files(path: string): Set<string> {
  const out = new Set<string>();
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === '.git') continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.add(relative(path, full));
    }
  };
  walk(path);
  return out;
}

const opts = (clone = ['cp', '-a']): Options => ({
  git: GIT ?? 'git',
  clone, // this test disk has no reflinks: the same steps, copied
  subvolume: ['mkdir'], // nor subvolumes
  snapshot: ['cp', '-a'],
  keepLater: (checkout) => Effect.sync(() => void later.push(checkout)),
  cwd: repo,
  err: (t) => errors.push(t),
});

describe.skipIf(!GIT)('with git', () => {
  // A main checkout with installed dependencies, a build cache, untracked junk and an uncommitted edit, and a commit
  // ahead of it for the new worktree.
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'worktree-'));
    repo = join(tmp, 'main');
    errors = [];
    later = [];
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    write(`${repo}/.gitignore`, 'node_modules/\n.turbo/\ndist/\n');
    write(`${repo}/app.js`, 'v1');
    write(`${repo}/lib.js`, 'same');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'one');
    git(repo, 'branch', 'feature');
    write(`${repo}/app.js`, 'v2');
    git(repo, 'commit', '-qam', 'two');
    git(repo, 'checkout', '-q', 'feature'); // the main checkout sits on the older commit
    write(`${repo}/node_modules/react/index.js`, 'react');
    write(`${repo}/dist/out.js`, 'built');
    write(`${repo}/.turbo/cache/x.tar.zst`, 'cache');
    write(`${repo}/scratch.txt`, 'untracked junk');
    write(`${repo}/lib.js`, 'edited in main, not committed');
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test('a worktree is a clone of the main checkout, checked out at its target', () => {
    const wt = join(tmp, 'wt');
    expect(main(['add', wt, 'main'], opts())).toBe(0);
    expect(files(wt)).toEqual(
      new Set(['.gitignore', 'app.js', 'lib.js', 'node_modules/react/index.js', 'dist/out.js']),
    );
    expect(readFileSync(join(wt, 'app.js'), 'utf8')).toBe('v2'); // the target's, not the main checkout's
    expect(readFileSync(join(wt, 'lib.js'), 'utf8')).toBe('same'); // the main checkout's edit stays there
    expect(git(wt, 'status', '--porcelain')).toBe('');
    git(repo, 'worktree', 'remove', wt); // an ordinary worktree: plain git removes it
    expect(existsSync(wt)).toBe(false);
  });

  test('the packages are kept once cloned, and the next worktree is a snapshot of them until an install', () => {
    const kept = join(repo, '.git', KEPT);
    expect(main(['add', join(tmp, 'one'), 'main'], opts())).toBe(0);
    expect(later).toEqual([repo]); // cloned: the copy is made afterwards
    expect(main(['keep', repo], opts())).toBe(0);
    const [first = '', ...others] = readdirSync(kept);
    expect(others).toEqual([]);
    writeFileSync(join(kept, first, 'from-the-copy.js'), '');
    expect(main(['add', '--detach', join(tmp, 'two'), 'main'], opts())).toBe(0);
    expect(existsSync(join(tmp, 'two/node_modules/from-the-copy.js'))).toBe(true);
    expect(existsSync(join(tmp, 'two/dist/out.js'))).toBe(true); // the rest is cloned as ever
    expect(later).toEqual([repo]);

    write(`${repo}/node_modules/vue/index.js`, 'vue'); // an install
    expect(main(['add', '--detach', join(tmp, 'three'), 'main'], opts())).toBe(0);
    expect(existsSync(join(tmp, 'three/node_modules/vue/index.js'))).toBe(true);
    expect(later).toEqual([repo, repo]);
    expect(main(['keep', repo], opts())).toBe(0);
    expect(readdirSync(kept)).toHaveLength(1);
    expect(readdirSync(kept)).not.toContain(first); // the older copy goes
  });

  test('a disk without subvolumes keeps no copy, and one being made is left alone', () => {
    const kept = join(repo, '.git', KEPT);
    expect(main(['keep', repo], { ...opts(), subvolume: ['false'] })).toBe(0);
    expect(readdirSync(kept)).toEqual([]);
    mkdirSync(join(kept, 'making'));
    expect(main(['keep', repo], opts())).toBe(0);
    expect(readdirSync(kept)).toEqual(['making']);
  });

  test('a disk that cannot clone gets a plain worktree', () => {
    const wt = join(tmp, 'wt');
    expect(main(['add', '-b', 'topic', wt, 'main'], opts(['false']))).toBe(0);
    expect(files(wt)).toEqual(new Set(['.gitignore', 'app.js', 'lib.js']));
    expect(readFileSync(join(wt, 'app.js'), 'utf8')).toBe('v2');
    expect(git(wt, 'status', '--porcelain')).toBe('');
    expect(errors.join('')).toContain('a plain checkout instead');
  });

  test('--no-checkout is kept where nothing was cloned', () => {
    const wt = join(tmp, 'wt');
    expect(main(['add', '--no-checkout', wt, 'main'], opts(['false']))).toBe(0);
    expect(files(wt)).toEqual(new Set());
  });

  test("a failing add is git's own answer", () => {
    expect(main(['add', join(tmp, 'wt'), 'no-such-branch'], opts())).not.toBe(0);
  });
});

test('anything but add is a usage error', () => {
  errors = [];
  expect(main(['list'], { ...opts([]), cwd: '.' })).toBe(2);
  expect(errors.join('')).toContain('usage');
});

describe('the git shim', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shim-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runShim(args: string[]): string {
    const fake = join(dir, 'fake');
    writeFileSync(fake, '#!/bin/sh\necho "$(basename "$0") $PWD $*"\n');
    chmodSync(fake, 0o755);
    const p = Bun.spawnSync(['bash', join(IMAGE, 'agent-git'), ...args], {
      env: { ...process.env, AGENT_GIT_WORKTREE: fake, AGENT_REAL_GIT: fake },
    });
    return p.stdout.toString().trim();
  }

  test('only worktree add goes to the cloner', () => {
    const here = join(dir, 'repo');
    mkdirSync(here);
    expect(runShim(['-C', here, 'worktree', 'add', 'x', 'main'])).toBe(`fake ${here} add x main`);
    expect(runShim(['worktree', 'add', '-b', 't', 'x']).endsWith('add -b t x')).toBe(true);
    expect(runShim(['worktree', 'remove', 'x']).endsWith('worktree remove x')).toBe(true); // plain git
    expect(runShim(['status', '--short']).endsWith('status --short')).toBe(true);
  });
});
