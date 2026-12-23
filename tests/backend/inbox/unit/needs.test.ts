// What needs the person on Home: updates held back, failed asks and jobs, the owner's decisions, a stuck T3 update, the
// disk filling, and the rows each person sees of their own agents alone.
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { reviewOfClosedPr, secretNeeds } from '#backend/src/features/inbox/index.ts';
import type { JobView } from '@agentlab/core/jobs';
import { nav, overview } from '#backend/src/features/overview/index.ts';
import { companionPage, health, outcome } from '#backend/src/features/companions/utils/screens.ts';
import type { AppLink } from '#backend/src/features/companions/utils/view.ts';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import { OMAR } from '#tests/backend/support/hub/fixtures.ts';
import { post, testHub, viewAs, type TestHub } from '#tests/backend/support/hub/harness.ts';

type Json = Record<string, unknown>;

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

const local = (): ReturnType<typeof viewAs> => viewAs(t);
const as = (email: string): ReturnType<typeof viewAs> => viewAs(t, email);

describe('needs', () => {
  test('an update held back says its first error and when it is tried again, and opens with its log', async () => {
    t.up.hostHeld = [
      {
        name: 'npm:oxlint-tsgolint',
        version: '7.0.2009',
        check: 'verify',
        at: Date.now() - 3_600_000,
        rolledBack: false,
        error: 'Lint failed: apps/x.test.ts:12 void operator is useless here (no-meaningless-void-operator)',
        log: 'x typescript(no-meaningless-void-operator): void operator is useless here',
        retryAt: Date.now() + 14 * 3_600_000,
      },
    ];
    const needs = ((await overview(local())) as { needs: Json[] }).needs;
    const held = needs.find((n) => n['title'] === 'Update held back: oxlint-tsgolint 7.0.2009');
    expect(held?.['detail']).toBe(
      'Not taken. Lint failed: apps/x.test.ts:12 void operator is useless here (no-meaningless-void-operator). ' +
        'Tried again at the next dependency run (in 14 hours) once agentlab is updated or a newer version is out.',
    );
    expect(held?.['to']).toBe('/jobs?held=npm%3Aoxlint-tsgolint');
  });

  test('a failed ask offers Retry and Dismiss, and Dismiss clears the alert', async () => {
    const view = {
      queue: 'asks',
      id: 'ask-1',
      name: 'ask',
      title: 'Stop a task',
      state: 'failed' as const,
      attempt: 1,
      attempts: 1,
      nextTryAt: null,
      failedReason: 'internal error',
      progress: null,
      createdAt: Date.now() - 60_000,
      finishedAt: Date.now() - 30_000,
    };
    t.background.failed['scout'] = [view];
    const alert = async (): Promise<Json | undefined> =>
      ((await overview(local())) as { needs: Json[] }).needs.find(
        (n) => n['title'] === 'Stop a task did not go through',
      );
    const actions = ((await alert())?.['actions'] ?? []) as { label: string; url: string; body: unknown }[];
    const buttons = actions.map((a) => [a.label, a.url, a.body]);
    expect(buttons).toEqual([
      ['Retry', '/api/companions/scout/asks/retry', { id: 'ask-1' }],
      ['Dismiss', '/api/companions/scout/asks/dismiss', { id: 'ask-1' }],
    ]);
    expect((await post(t, '/api/companions/scout/asks/dismiss', { id: 'ask-1' })).status).toBe(200);
    expect(await alert()).toBeUndefined();
  });

  test('a review that failed because its PR was closed first is no alert, any other failed review is', async () => {
    const review = (id: string, failedReason: string): JobView => ({
      queue: 'reviews',
      id,
      name: 'review',
      title: `Review netzerosa/platform#${id}`,
      state: 'failed',
      attempt: 1,
      attempts: 1,
      nextTryAt: null,
      failedReason,
      progress: null,
      createdAt: Date.now() - 60_000,
      finishedAt: Date.now() - 30_000,
    });
    spyOn(t.hub.companionApi, 'jobs').mockResolvedValue([
      review('6905', 'GitHub 0: the PR is closed'),
      review('6906', 'the PR is closed'),
      review('6907', 'GitHub 404: Not Found'),
    ]);
    const titles = ((await overview(local())) as { needs: Json[] }).needs.map((n) => String(n['title']));
    expect(titles.filter((n) => n.includes('Review netzerosa/platform#'))).toEqual([
      'Scout: Review netzerosa/platform#6907 failed',
      'Helper: Review netzerosa/platform#6907 failed',
    ]);
    expect(reviewOfClosedPr(review('1', 'GitHub 0: the PR is closed'))).toBe(true);
    expect(reviewOfClosedPr({ ...review('1', 'the PR is closed'), name: 'turn' })).toBe(false);
  });

  test('the dependency job’s holds and its last run’s flakes share one calm card; a rolled-back update keeps its own', async () => {
    const at = Date.now() - 3_600_000;
    const hold = { check: 'test', at, rolledBack: false, retryAt: Date.now() + 14 * 3_600_000 };
    t.up.hostHeld = [
      { ...hold, name: 'npm:zod', version: '4.7.0', error: 'A test failed: zod broke the queue tests' },
      { ...hold, name: 'image:gowa', version: 'ghcr.io/x/gowa:v9.12.0', error: 'A test failed: the render.' },
      { ...hold, name: 'image:traefik', version: 'traefik:v3.4.0', check: 'healthy', rolledBack: true, retryAt: null },
    ];
    t.up.hostRun = {
      at,
      state: 'done',
      upgraded: [{ name: 'bark', to: 'finab/bark-server:v2.4.0' }],
      flakes: [
        { job: 'tests (apps/hub)', kind: 'base' },
        { job: 'tests (tests/agentctl/agents)', kind: 'base' },
        { job: 'tests (tests/agentctl/app)', kind: 'base' },
        { job: 'tests (tests/platform/files)', kind: 'base' },
      ],
    };
    const needs = ((await overview(local())) as { needs: Json[] }).needs.filter((n) =>
      /^(Dependencies|Update held back)/.test(String(n['title'])),
    );
    expect(needs.map((n) => [n['title'], n['tone']])).toEqual([
      ['Update held back: traefik v3.4.0', 'warn'],
      ['Dependencies: 2 updates held back, 4 flaky checks to fix', 'info'],
    ]);
    expect(needs[1]?.['detail']).toBe(
      'zod 4.7.0: A test failed: zod broke the queue tests. gowa v9.12.0: A test failed: the render. ' +
        'Tried again at the next dependency run (in 14 hours) once agentlab is updated or a newer version is out. ' +
        "Tested on this machine. Not the upgrades' fault, so they were taken; fix these: 4 checks fail on this " +
        'machine without the upgrade too: tests (apps/hub); tests (tests/agentctl/{agents, app}); tests (tests/platform/files).',
    );
    expect(needs[1]?.['to']).toBe('/jobs');
    t.up.hostHeld = [];
    t.up.hostRun = null;
  });

  test('a connector whose sign-in was turned down is a Needs-you item opening the agent’s accounts', async () => {
    const titles = async (): Promise<Json[]> =>
      ((await overview(as('admin@example.com'))) as { needs: Json[] }).needs.filter((n) =>
        String(n['title']).startsWith('Sign in to Linear again'),
      );
    t.up.signinLost.add('admin'); // the hub keeps a summary a moment, so it is set before the first look
    const lost = await titles();
    const open = (n: Json | undefined) => ((n?.['actions'] ?? []) as { href: string }[]).map((a) => a.href);
    expect(lost.map((n) => [n['title'], n['tone'], open(n)])).toEqual([
      ['Sign in to Linear again', 'warn', ['/agents/admin/accounts']],
    ]);
  });

  test('a signed-in connector is no sign-in item', async () => {
    const needs = ((await overview(as('admin@example.com'))) as { needs: Json[] }).needs;
    expect(needs.filter((n) => String(n['title']) === 'Sign in to Linear again')).toEqual([]);
  });

  test("an agent's code index is one calm item for its owner, opening Sign-ins, and never a failed job", async () => {
    const titles = async (email: string): Promise<Json[]> =>
      ((await overview(as(email))) as { needs: Json[] }).needs.filter((n) =>
        /code index|not indexed|for code search/i.test(String(n['title'])),
      );
    t.up.codeIndexTrouble(); // agents report none by default (golden.test.ts): no item then
    const admin = await titles('admin@example.com');
    expect(admin.map((n) => [n['title'], n['tone'], n['count'], n['to']])).toEqual([
      ['admin: code index paused', 'warn', 0, '/agents/admin/accounts'],
    ]);
    expect(admin[0]?.['detail']).toBe('the code index is missing; agentctl update reinstalls it');
    const sara = await titles('sara@example.com');
    // one per agent of hers, never admin's
    expect(sara.map((n) => String(n['title'])).toSorted((a, b) => a.localeCompare(b))).toEqual([
      'lab: 1 project not indexed',
      'sara: 1 project not indexed',
    ]);
    expect(sara[0]?.['detail']).toBe('Open Sign-ins to see which and why');
  });

  test('T3 Connect on in an agent the cluster does not allow it for is a warning; off, or allowed, is none', async () => {
    const titles = async (): Promise<string[]> =>
      ((await overview(as('admin@example.com'))) as { needs: Json[] }).needs
        .map((n) => String(n['title']))
        .filter((title) => title.includes('T3 Connect'));
    t.up.t3Connect = {
      admin: { on: true, allowed: false, revoked: 2 },
      lab: { on: false, allowed: false, revoked: 0 },
      sara: { on: true, allowed: true, revoked: 0 },
    };
    expect(await titles()).toEqual(['admin: T3 Connect is on']);
  });

  test('one needs-you number is the sum of the counted items', async () => {
    const needs = ((await overview(local())) as { needs: Json[] }).needs;
    const asking = needs.find((n) => n['title'] === 'admin: 1 chat asking you');
    expect([asking?.['count'], asking?.['icon']]).toEqual([1, 'chat']);
    const menu = (await nav(local())) as { attention: number; agents: { companions: Json[] }[] };
    expect(menu.attention).toBe(needs.reduce((a, n) => a + Number(n['count']), 0));
    const scout = menu.agents.flatMap((a) => a.companions).find((c) => c['name'] === 'scout');
    expect(companionPage(local(), 'scout')['needsYou']).toBe(scout?.['waiting']);
  });

  test('the inbox has each decision under the item it counts in, for its owner only', async () => {
    const scouts = async (email: string): Promise<Json[]> =>
      ((await overview(as(email))) as { needs: Json[] }).needs.filter(
        (n) => (n['companion'] as Json | null)?.['name'] === 'scout',
      );
    // Omar's request counts in the loose item; Sara's post is under its task, which waits on the owner by its phase
    const mine = await scouts('admin@example.com');
    const rows: Record<string, unknown[]> = {};
    const faces: Record<string, unknown> = {};
    for (const n of mine) {
      for (const d of (n['decisions'] as Json[] | undefined) ?? []) {
        rows[String(d['id'])] = [n['count'], n['to'], d['who']];
        faces[String(d['who'])] = d['avatar']; // the asker's picture from the companion's people
      }
    }
    expect(rows).toEqual({
      'item|t2|4': [1, '/agents/admin/scout#work', 'Sara'],
      'ask|C0REQ:7.1': [1, '/agents/admin/scout#work', 'Omar'],
    });
    expect(faces).toEqual({ Sara: '', Omar: OMAR });
    const task = mine.find((n) => String(n['title']).endsWith('Draft the release notes'));
    expect([task?.['count'], task?.['to'], (task?.['companion'] as Json | undefined)?.['app']]).toEqual([
      1,
      '/agents/admin/scout#work',
      'slack',
    ]);
    // sara's own view: scout is not hers, so none of its decisions
    expect((await scouts('sara@example.com')).filter((n) => 'decisions' in n)).toEqual([]);
  });

  test('a secret waiting for its container to start is pending, not a problem', async () => {
    const added = 'companions/basil/agent-key.txt added';
    const at = Date.now();
    const snapshot = async (events: Json[], status: string) => {
      const base = await t.hub.host.snapshot();
      const row = { name: 'companion-k3fq', service: 'companion', stack: 'agentlab-companion-basil', state: 'running' };
      return {
        ...base,
        events: events as never,
        containers: { at: Date.now(), items: [{ ...row, status, image: '', created: null }], stacks: [] },
      };
    };
    // the watcher's words before and after it called this pending
    for (const e of [
      { detail: '✓ installed for the agent (bridge-key) · ✗ no running agentlab-companion-basil', ok: false },
      { detail: '✓ installed for the agent (bridge-key) · ✓ applies when agentlab-companion-basil starts', ok: true },
    ]) {
      expect([...secretNeeds(await snapshot([{ at, kind: 'secret', title: added, ...e }], 'Up 2 hours'))]).toEqual([]);
    }
    const failed = {
      at: at - MINUTE_MS,
      kind: 'secret',
      title: added,
      detail: '✓ installed for the agent (bridge-key) · ✗ restarting agentlab-companion-basil failed: Error',
      ok: false,
    };
    // running since before the change: it has not read it
    const found = [...secretNeeds(await snapshot([failed], 'Up 2 hours (healthy)'))];
    expect(found).toHaveLength(1);
    expect([...secretNeeds(await snapshot([failed], 'Up 5 seconds'))]).toEqual([]); // started since: it read it then
    const token = {
      at,
      kind: 'secret',
      title: 'companions/basil/bot-token.txt changed',
      detail: '✓ restarted agentlab-companion-basil', // a later change's restart loaded it too
      ok: true,
    };
    expect([...secretNeeds(await snapshot([token, failed], 'Up 2 hours'))]).toEqual([]);
    const item = (found[0] as unknown as [unknown, Json])[1];
    expect(item['title']).toBe('Secret not applied: companions/basil/agent-key.txt');
    expect(String(item['detail'])).toStartWith('restarting agentlab-companion-basil failed: Error. Restart its');
  });

  test('a companion not set up', async () => {
    expect(companionPage(local(), 'helper')['state']).toBe('unconfigured');
    const needs = new Map(((await overview(local())) as { needs: Json[] }).needs.map((n) => [n['title'], n]));
    const helper = needs.get('Helper is not set up yet');
    expect(helper?.['tone']).toBe('info');
    expect(String(helper?.['detail'])).toContain('Its Telegram bot or secrets are missing');
  });

  test('Health names the app that is down, not its home app', () => {
    const app = (name: string, state: AppLink['state']): Pick<AppLink, 'name' | 'state'> => ({ name, state });
    const h = health({ connected: false, workspace: 'https://acme.slack.com' }, [
      app('Slack', 'live'),
      app('WhatsApp', 'offline'),
    ]);
    expect([h['connected'], h['down']]).toEqual([false, ['WhatsApp']]);
  });

  test('a review paused by a usage limit counts as in review', () => {
    expect(outcome({ review: { status: 'paused', resumes_at: 1_794_783_000_000, counts: null } })).toBe('reviewing');
    expect(outcome({ review: { status: 'failed' } })).toBe('failed');
  });

  test("Home sums up each companion's reviews", async () => {
    const reviews = ((await overview(local())) as { reviews: Json[] }).reviews;
    expect(reviews).toHaveLength(1);
    const r = reviews[0] ?? {};
    expect(r['name']).toBe('scout');
    expect(r['counts']).toEqual({ findings: 1, reviewing: 2, blocking: 1 });
    expect(r['batch']).toEqual({ of: 3, done: 1, now: { number: 13, title: 'Fix the date picker on Safari' } });
  });
});
