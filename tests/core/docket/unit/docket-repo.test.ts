import { describe, expect, test } from 'bun:test';
import { githubName, repoFolder } from '#packages/core/src/docket-repo.ts';

const REPOS = [
  { folder: 'companions', github: '' },
  { folder: 'acme-app', github: 'example/app' },
  { folder: 'tracker', github: 'acme/tracker' },
];

describe('a repository setting in the workspace', () => {
  test('a folder by its name or its path in the workspace', () => {
    expect(repoFolder('acme-app', REPOS)).toBe('acme-app');
    expect(repoFolder('/workspace/acme-app', REPOS)).toBe('acme-app');
    expect(repoFolder('/workspace/acme-app/', REPOS)).toBe('acme-app');
    expect(repoFolder('platform', REPOS)).toBe('');
  });

  test('a GitHub owner/name or URL by the folder whose origin it is', () => {
    expect(repoFolder('example/app', REPOS)).toBe('acme-app');
    expect(repoFolder('Example/App', REPOS)).toBe('acme-app');
    expect(repoFolder('https://github.com/example/app', REPOS)).toBe('acme-app');
    expect(repoFolder('git@github.com:example/app.git', REPOS)).toBe('acme-app');
    expect(repoFolder('other/platform', REPOS)).toBe('');
  });

  test('owner/name of a folder with no GitHub origin, by its name as before; never one whose origin differs', () => {
    expect(repoFolder('acme/companions', REPOS)).toBe('companions');
    expect(repoFolder('someone/tracker', REPOS)).toBe('');
  });

  test('nothing set, nothing named', () => {
    expect(repoFolder('', REPOS)).toBe('');
    expect(repoFolder('  ', REPOS)).toBe('');
  });

  test('GitHub names of remotes and links', () => {
    expect(githubName('https://github.com/acme/app.git')).toBe('acme/app');
    expect(githubName('git@github.com:acme/app.git')).toBe('acme/app');
    expect(githubName('ssh://git@github.com/acme/app')).toBe('acme/app');
    expect(githubName('https://github.com/acme/app/pull/12')).toBe('acme/app');
    expect(githubName('https://github.com/acme/app/tree/docket/eng-1-fix')).toBe('acme/app');
    expect(githubName('https://gitlab.com/acme/app')).toBe('');
  });
});
