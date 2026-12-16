// The workspace's repositories as git has them: their GitHub origins, their files (read again on a new HEAD) and what
// the model is shown of each.
import { describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner } from '#backend/src/core/runner.ts';
import { realShell } from '#backend/src/core/shell.ts';
import { WorkspaceHost, WorkspaceService } from '#backend/src/features/workspace/index.ts';

const serviceAt = (root: string) =>
  Effect.runSync(
    Effect.service(WorkspaceService).pipe(
      Effect.provide(
        WorkspaceService.layer.pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(WorkspaceHost, { root, sh: realShell }), Runner.layer(Effect))),
        ),
      ),
    ),
  );
const workspaceAt = (root: string) => serviceAt(root).plain;

function git(dir: string, ...args: string[]): void {
  const r = Bun.spawnSync(['git', '-C', dir, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
}

function repo(root: string, name: string, files: Record<string, string>, origin = ''): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  commit(dir, files);
  return dir;
}

function commit(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, 'add', '-A');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'files');
}

describe('the workspace', () => {
  test('its repositories with their GitHub origins, their files per HEAD, and each one for the model', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-'));
    const web = repo(
      root,
      'web',
      { 'README.md': '# Web\n\nThe shop front.\n', 'src/app.tsx': '' },
      'git@github.com:acme/web.git',
    );
    repo(root, 'notes', { 'a.md': '' });
    mkdirSync(join(root, 'worktrees'));
    const ws = workspaceAt(root);
    expect(await ws.repos()).toEqual([
      { folder: 'notes', github: '' },
      { folder: 'web', github: 'acme/web' },
    ]);
    expect(await ws.files('web')).toEqual(['README.md', 'src/app.tsx']);
    commit(web, { 'src/cart.tsx': '' });
    expect(await ws.files('web')).toEqual(['README.md', 'src/app.tsx', 'src/cart.tsx']);
    expect(ws.about('web')).toBe('  Top level: README.md, src\n  | # Web\n  | The shop front.');
    expect(await ws.files('gone')).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  test('the repository an issue names a file of, the model when nothing says, and the one that answer names', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workspace-'));
    repo(root, 'web', { 'src/cart.tsx': '' });
    repo(root, 'api', { 'src/orders.ts': '' });
    const service = serviceAt(root);
    const pick = (ask: (prompt: string) => Promise<string>, clues: Parameters<typeof service.pick>[1]) =>
      Effect.runPromise(service.pick(ask, clues));
    const asked: string[] = [];
    let answer = 'NONE';
    const ask = (prompt: string) => {
      asked.push(prompt);
      return Promise.resolve(answer);
    };
    const clues = (body: string) => ({
      issue: { title: 'It breaks', body, labels: [], board: { key: 'SHP', name: 'Shop' } },
      hints: { comments: [], links: [] },
      history: [],
    });
    expect(await pick(ask, clues('see src/cart.tsx'))).toEqual({
      folder: 'web',
      why: 'Picked web: the issue names src/cart.tsx, which is there',
    });
    expect(asked).toEqual([]);
    expect(await pick(ask, clues('it is slow'))).toBeUndefined();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('- web');
    answer = 'api';
    expect(await pick(ask, clues('it is slow'))).toEqual({
      folder: 'api',
      why: "Picked api: asked the model, which read the issue and each repository's README",
    });
    rmSync(root, { recursive: true, force: true });
  });
});
