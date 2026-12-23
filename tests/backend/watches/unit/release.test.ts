import { describe, expect, test } from 'bun:test';
import { trustOf, type Mcp, type Tool } from '#backend/src/features/connectors/index.ts';
import { prLinks, prRef } from '@agentlab/core/pull-rules';
import {
  contains,
  deploys,
  prInfo,
  releaseSeen,
  SignalRefused,
  type Approved,
  type Gh,
} from '#backend/src/features/watches/utils/release.ts';
import type { ReleaseSignal } from '#backend/src/features/watches/utils/spec.ts';

const none: Approved = () => false;

// GitHub as the gh CLI answers: each call matched by a piece of its arguments.
function fakeGh(routes: Record<string, unknown>): Gh & { asked: string[] } {
  const asked: string[] = [];
  const gh = (args: string[]) => {
    const line = args.join(' ');
    asked.push(line);
    const key = Object.keys(routes).find((k) => line.includes(k));
    if (key === undefined) return Promise.resolve({ code: 1, out: 'Not Found' });
    const v = routes[key];
    return Promise.resolve({ code: 0, out: typeof v === 'string' ? v : JSON.stringify(v) });
  };
  return Object.assign(gh, { asked });
}

const noMcp: Mcp = {
  tools: () => Promise.reject(new Error('no')),
  call: () => Promise.reject(new Error('no')),
  close: () => Promise.resolve(),
};

describe('release detection', () => {
  test('a PR link or owner/repo#N', () => {
    expect(prRef('look at https://github.com/acme/api/pull/123 please')).toEqual({ repo: 'acme/api', number: 123 });
    expect(prRef('acme/api#7')).toEqual({ repo: 'acme/api', number: 7 });
    expect(prRef('the payments PR')).toBeUndefined();
    expect(prLinks('github.com/a/b/pull/1 then https://github.com/c/d/pull/22')).toEqual([
      { repo: 'a/b', number: 1 },
      { repo: 'c/d', number: 22 },
    ]);
  });

  test('each GitHub signal lists its production deploys, newest first', async () => {
    const gh = fakeGh({
      'deployments?environment=production': [
        { id: 2, sha: 'b' },
        { id: 1, sha: 'a' },
      ],
      'deployments/2/statuses': [{ state: 'in_progress' }],
      'deployments/1/statuses': [{ state: 'success', created_at: '2027-01-15T08:00:00Z' }],
      'workflows/deploy.yml/runs?branch=main&status=success': {
        workflow_runs: [{ head_sha: 'w', updated_at: '2027-01-15T09:00:00Z', run_number: 40 }],
      },
      'releases?per_page': [
        { tag_name: 'v2', published_at: '2027-01-15T10:00:00Z' },
        { tag_name: 'v2-rc', prerelease: true },
      ],
      'commits/v2': { sha: 'r' },
      // newest by commit date, whatever their names (an annotated tag points at its commit through a tag object)
      'api graphql': {
        data: {
          repository: {
            refs: {
              nodes: [
                { name: 'deploy-9', target: { oid: 't9', committedDate: '2027-01-15T10:00:00Z' } },
                { name: 'deploy-10', target: { target: { oid: 't10', committedDate: '2027-01-15T11:00:00Z' } } },
              ],
            },
          },
        },
      },
    });
    const signal = (s: ReleaseSignal) => deploys(gh, noMcp, 'acme/api', s, none);
    expect(await signal({ kind: 'github-deployment', environment: 'production' })).toEqual([
      { sha: 'a', at: Date.parse('2027-01-15T08:00:00Z'), label: 'deployment 1 to production' },
    ]);
    expect((await signal({ kind: 'workflow', workflow: 'deploy.yml', branch: 'main' }))[0]?.label).toBe(
      'deploy.yml run 40',
    );
    expect((await signal({ kind: 'github-release', prefix: '' })).map((d) => d.sha)).toEqual(['r']);
    expect((await signal({ kind: 'tag', prefix: 'deploy-' })).map((d) => d.sha)).toEqual(['t10', 't9']);
  });

  test('one app of several is live with its own release, wherever GitHub lists it', async () => {
    // as GitHub answers: the server's older release first, marked latest, then the app's newer ones
    const gh = fakeGh({
      'releases?per_page': [
        { tag_name: 'v3', published_at: '2027-01-15T09:00:00Z' },
        { tag_name: 'app-v2-ios', published_at: '2027-01-15T13:43:45Z' },
        { tag_name: 'app-v2-android', published_at: '2027-01-15T13:43:49Z' },
      ],
      'commits/v3': { sha: 'old' },
      'commits/app-v2-ios': { sha: 'merge' },
      'commits/app-v2-android': { sha: 'merge' },
      'compare/merge...old': 'behind',
    });
    const seen = (prefix: string) =>
      releaseSeen(gh, noMcp, 'acme/api', { kind: 'github-release', prefix }, 'merge', false, none);
    const live = { kind: 'released', at: Date.parse('2027-01-15T13:43:45Z'), label: 'release app-v2-ios' };
    expect(await seen('')).toMatchObject(live);
    expect(await seen('app-v')).toMatchObject(live);
    expect(await seen('v')).toMatchObject({ kind: 'waiting' });
  });

  test('the PR as GitHub shows it: its stages, review and checks, author, draft and head', async () => {
    const gh = fakeGh({
      'pr view 7': {
        title: 'Faster board',
        url: 'https://github.com/acme/api/pull/7',
        state: 'OPEN',
        mergeCommit: null,
        files: [{ path: 'src/board.ts' }],
        createdAt: '2027-01-15T08:00:00Z',
        mergedAt: null,
        reviewDecision: 'APPROVED',
        statusCheckRollup: [{ conclusion: 'SUCCESS' }, { status: 'IN_PROGRESS' }],
        author: { login: 'sam' },
        isDraft: true,
        headRefOid: 'h1',
      },
    });
    expect(await prInfo(gh, 'acme/api', 7)).toMatchObject({
      openedAt: Date.parse('2027-01-15T08:00:00Z'),
      mergedAt: 0,
      review: 'approved',
      checks: 'pending',
      author: 'sam',
      draft: true,
      head: 'h1',
    });
  });

  test('a connected tool that lists deploys counts too, when code may call it: looked at again on every poll', async () => {
    let annotations: Tool['annotations'] = { readOnlyHint: true };
    const called: string[] = [];
    const mcp: Mcp = {
      ...noMcp,
      tools: () => Promise.resolve([{ name: 'find_releases', annotations }]),
      call: (_server, tool) => {
        called.push(tool);
        return Promise.resolve({
          content: [
            { type: 'text', text: JSON.stringify({ releases: [{ ref: 'abc', finished: '2027-01-15T08:00:00Z' }] }) },
          ],
        });
      },
    };
    const signal: ReleaseSignal = {
      kind: 'mcp',
      server: 'errors',
      tool: 'find_releases',
      args: {},
      rows: ['releases'],
      sha: ['ref'],
      at: ['finished'],
    };
    const poll = (approved: Approved) =>
      deploys(fakeGh({}), mcp, 'acme/api', signal, approved).then(
        (got) => got,
        (e: unknown) => (e instanceof SignalRefused ? e.message : 'thrown'),
      );
    expect(await poll(none)).toEqual([{ sha: 'abc', at: Date.parse('2027-01-15T08:00:00Z'), label: 'errors deploy' }]);
    annotations = undefined; // its server no longer says it is read-only: the owner's approval decides
    expect(await poll(none)).toBe('errors/find_releases is not approved');
    expect((await poll(() => true)).length).toBe(1);
    annotations = { destructiveHint: true }; // marked as changing things: never, approved or not
    expect(await poll(() => true)).toBe('errors marks find_releases as one that changes things');
    expect(called).toEqual(['find_releases', 'find_releases']);
  });

  test('a deploy counts when it contains the merge commit; a newer one without it is a rollback', async () => {
    const gh = fakeGh({
      'compare/m...d1': 'ahead\n',
      'compare/m...d0': 'behind\n',
      'deployments?environment=production': [{ id: 5, sha: 'd0' }],
      'deployments/5/statuses': [{ state: 'success', created_at: '2027-01-15T12:00:00Z' }],
    });
    expect([
      await contains(gh, 'acme/api', 'm', 'd1'),
      await contains(gh, 'acme/api', 'm', 'd0'),
      await contains(gh, 'acme/api', 'm', 'm'),
    ]).toEqual([true, false, true]);
    const signal = { kind: 'github-deployment', environment: 'production' } as const;
    expect(await releaseSeen(gh, noMcp, 'acme/api', signal, 'm', false, none)).toEqual({
      kind: 'waiting',
      saw: 'newest is deployment 5 to production (d0), without it',
    });
    expect((await releaseSeen(gh, noMcp, 'acme/api', signal, 'm', true, none)).kind).toBe('rolled_back');
  });

  test('released at the oldest deploy with the merge, not the newest', async () => {
    const gh = fakeGh({
      'compare/m...d3': 'ahead\n',
      'compare/m...d2': 'identical\n',
      'compare/m...d1': 'behind\n',
      'deployments?environment=production': [
        { id: 3, sha: 'd3' },
        { id: 2, sha: 'd2' },
        { id: 1, sha: 'd1' },
      ],
      'deployments/3/statuses': [{ state: 'success', created_at: '2027-01-15T14:00:00Z' }],
      'deployments/2/statuses': [{ state: 'success', created_at: '2027-01-15T10:00:00Z' }],
      'deployments/1/statuses': [{ state: 'success', created_at: '2027-01-15T08:00:00Z' }],
    });
    const signal = { kind: 'github-deployment', environment: 'production' } as const;
    expect(await releaseSeen(gh, noMcp, 'acme/api', signal, 'm', false, none)).toEqual({
      kind: 'released',
      at: Date.parse('2027-01-15T10:00:00Z'),
      label: 'deployment 2 to production',
    });
  });

  test('GitHub not answering the compare is no rollback: it throws, and the poll tries again', async () => {
    const gh = fakeGh({
      'deployments?environment=production': [{ id: 5, sha: 'd2' }],
      'deployments/5/statuses': [{ state: 'success', created_at: '2027-01-15T12:00:00Z' }],
    }); // compare/m...d2 answers "Not Found" with a failing exit, as a rate limit does
    const refused = (p: Promise<unknown>) =>
      p.then(
        () => '',
        (e: unknown) => (e instanceof Error ? e.message : ''),
      );
    expect(await refused(contains(gh, 'acme/api', 'm', 'd2'))).toContain('GitHub did not compare');
    const signal = { kind: 'github-deployment', environment: 'production' } as const;
    expect(await refused(releaseSeen(gh, noMcp, 'acme/api', signal, 'm', true, none))).toContain(
      'GitHub did not compare',
    );
  });
});

describe('a tool’s trust', () => {
  test('code calls a tool marked read-only, or one the owner approved; one marked destructive never', () => {
    const t = (annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } | undefined) => ({
      name: 'x',
      annotations,
    });
    expect([
      trustOf(t({ readOnlyHint: true }), false),
      trustOf(t(undefined), false),
      trustOf(t(undefined), true),
      trustOf(t({ readOnlyHint: false }), true),
      trustOf(t({ destructiveHint: true }), true),
      trustOf(t({ readOnlyHint: true, destructiveHint: true }), true),
    ]).toEqual(['read_only', 'asks', 'approved', 'approved', 'refused', 'refused']);
  });
});
