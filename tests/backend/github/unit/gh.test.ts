import { expect, test } from 'bun:test';
import { Effect } from 'effect';
import { checksOf, failedChecks, pullState, pulls } from '#backend/src/features/github/index.ts';

test("gh's checks as one: a failure of any kind wins, then anything not passed yet", () => {
  expect(checksOf([])).toBe('');
  expect(checksOf(undefined)).toBe('');
  expect(checksOf([{ conclusion: 'SUCCESS' }, { conclusion: 'SKIPPED' }, { state: 'SUCCESS' }])).toBe('passing');
  expect(checksOf([{ conclusion: 'SUCCESS' }, { conclusion: '', status: 'IN_PROGRESS' }])).toBe('running');
  expect(checksOf([{ state: 'PENDING' }, { conclusion: 'ACTION_REQUIRED' }])).toBe('failing');
  expect(checksOf([{ conclusion: 'STARTUP_FAILURE' }])).toBe('failing');
  expect(checksOf([{ conclusion: 'STALE' }])).toBe('running'); // one it doesn't know never passes
});

test('the failed checks are named with where their log is: a check run by its name, a status by its context', () => {
  expect(
    failedChecks([
      { name: 'test', conclusion: 'FAILURE', detailsUrl: 'https://github.com/acme/api/actions/runs/9/job/1' },
      { name: 'lint', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/acme/api/actions/runs/9/job/2' },
      { context: 'ci/build', state: 'ERROR', targetUrl: 'https://ci.example/b/3' },
    ]),
  ).toEqual([
    { name: 'test', url: 'https://github.com/acme/api/actions/runs/9/job/1' },
    { name: 'ci/build', url: 'https://ci.example/b/3' },
  ]);
  expect(failedChecks(undefined)).toEqual([]);
});

test('a merge only takes the head that was checked', () => {
  expect(pulls.merge({ repo: 'acme/api', number: 7 }, 'h1')).toEqual([
    'pr',
    'merge',
    '7',
    '-R',
    'acme/api',
    '--squash',
    '--match-head-commit',
    'h1',
  ]);
});

test("a pull request's state from gh: its checks as one, its files, its head; nothing when gh refuses", async () => {
  const view = JSON.stringify({
    state: 'OPEN',
    statusCheckRollup: [{ conclusion: 'SUCCESS' }],
    files: [{ path: 'a.ts' }, { path: 'b.ts' }],
    isDraft: true,
    headRefOid: 'h1',
  });
  const asked: string[][] = [];
  const answer = (code: number, out: string) => (argv: string[]) => {
    asked.push(argv);
    return Effect.succeed({ code, out });
  };
  const pr = { repo: 'acme/api', number: 7 };
  expect(await Effect.runPromise(pullState(answer(0, view), pr))).toEqual({
    state: 'OPEN',
    ci: 'passing',
    files: ['a.ts', 'b.ts'],
    draft: true,
    head: 'h1',
    failing: [],
  });
  expect(asked[0]?.slice(0, 3)).toEqual(['pr', 'view', '7']);
  expect(await Effect.runPromise(pullState(answer(1, view), pr))).toBeUndefined();
  expect(await Effect.runPromise(pullState(answer(0, 'not json'), pr))).toBeUndefined();
});
