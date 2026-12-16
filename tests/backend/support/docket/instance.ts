// A throwaway Docket for the hub's browser suite (apps/web/test.sh): the real service in memory over the hub's example
// people (admin, who owns agent admin; sara, who owns sara and lab), sign-in off and admin the one at the host port,
// seeded with team and private boards, issues with every property, runs and a failed call. Its agents are not there:
// what it would send them stays in its queue. POST /test/reset puts the seed back ({ empty: true }: no boards).
// Linear is a fake (lin_api_test… keys), POST /test/import moves an import's job along, and POST /test/report a run
// as its agent would; POST /test/old-closed adds issues closed a month ago.
// Usage: DOCKET_PORT=<port> bun tests/docket/support/instance.ts
import type { JobView } from '@agentlab/core/jobs';
import type { RunWait } from '@agentlab/core/docket-model';
import { logger } from '@agentlab/platform/log';
import { AuthenticationLinearError, NetworkLinearError } from '@linear/sdk';
import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { createServer } from 'node:http';
import { buildApp } from '#backend/src/entry/docket.ts';
import type { JobInfo } from '#backend/src/core/docket-jobs.ts';
import { FilesConfig } from '#backend/src/features/files/index.ts';
import { issues } from '#backend/src/features/issues/index.ts';
import {
  LinearClient,
  LinearKeysService,
  type LinearApi,
  type LinearTeam,
} from '#backend/src/features/linear/index.ts';
import { runView } from '#backend/src/features/runs/index.ts';
import { report } from './runs.ts';
import { openDb } from './database.ts';
import { down, unreachable } from './linear-fake.ts';
import { ctxOf } from './ctx.ts';
import { clusterOf, RecordedJobs, servicesFor } from './memory.ts';

const ADMIN = 'admin@example.com';
const SARA = 'sara@example.com';
const DAY = 86_400_000;

// a retried call goes back to the queue, as BullMQ moves it; an import waits, and POST /test/import moves it
class Jobs extends RecordedJobs {
  importView: JobView | null = null;

  override retry(id: string) {
    return super.retry(id).pipe(Effect.tap((known) => (known ? this.dismiss(id) : Effect.void)));
  }
  override linearImport(board: string, person: string) {
    return super.linearImport(board, person).pipe(
      Effect.tap((id) =>
        Effect.sync(() => {
          this.importView = {
            queue: 'docket',
            id,
            name: 'linear-import',
            title: 'Import a board from Linear',
            state: 'waiting',
            attempt: 0,
            attempts: 3,
            nextTryAt: null,
            failedReason: null,
            progress: null,
            createdAt: Date.now(),
            finishedAt: null,
          };
        }),
      ),
    );
  }
  override find(id: string) {
    const view = this.importView;
    if (view?.id !== id) return super.find(id);
    const found: JobInfo = {
      view,
      issue: '',
      agent: '',
      person: this.imports.at(-1)?.person ?? '',
      data: undefined,
    };
    return Effect.succeed<JobInfo | undefined>(found);
  }
}

// Linear for the import's sheet: lin_api_test… sees two teams, lin_api_down finds Linear down, lin_api_none sees no
// team, any other key is refused.
const STATES = [
  { id: 's-backlog', name: 'Backlog', type: 'backlog', color: '#bec2c8', position: 0 },
  { id: 's-todo', name: 'Todo', type: 'unstarted', color: '#e2e2e2', position: 1 },
  { id: 's-doing', name: 'In Progress', type: 'started', color: '#f2c94c', position: 2 },
  { id: 's-review', name: 'In Review', type: 'started', color: '#0f783c', position: 3 },
  { id: 's-done', name: 'Done', type: 'completed', color: '#5e6ad2', position: 4 },
  { id: 's-canceled', name: 'Canceled', type: 'canceled', color: '#95a2b3', position: 5 },
];
const LINEAR_ISSUES = [
  ['Checkout fails on Safari 17', 's-doing', 'started', 2],
  ['Export invoices as CSV', 's-todo', 'unstarted', 3],
  ['Dark mode for emails', 's-backlog', 'backlog', 4],
  ['Rate-limit the login form', 's-review', 'started', 1],
  ['Ship the pricing page', 's-done', 'completed', 2],
] as const;
const linearIssues = () =>
  LINEAR_ISSUES.map(([title, stateId, stateType, priority], n) => ({
    id: `lin-${n}`,
    identifier: `PROD-${n + 1}`,
    url: `https://linear.app/example/issue/PROD-${n + 1}`,
    title,
    description: '',
    priority,
    estimate: null,
    dueDate: null,
    updatedAt: new Date(Date.now() - n * DAY).toISOString(),
    archived: false,
    stateId,
    stateType,
    stateName: STATES.find((s) => s.id === stateId)?.name ?? '',
    labels: [],
    comments: [],
    assignee: null,
    parent: null,
    cycle: null,
    project: null,
    milestone: null,
    attachments: [],
    relations: [],
    subscribers: [],
    history: [],
    stateChange: null,
  }));
const readOnly = () => Effect.fail(unreachable(new Error('read-only')));
const fakeLinear = (teams: LinearTeam[]): LinearApi => ({
  teams: () => Effect.succeed(teams),
  viewer: () => Effect.succeed({ id: 'u-admin', name: 'Admin', email: ADMIN, avatar: '' }),
  users: () => Effect.succeed([]),
  states: () => Effect.succeed({ states: STATES, labels: [] }),
  issuesSince: () => Effect.succeed(linearIssues()),
  issuesByIds: (ids) => Effect.succeed(linearIssues().filter((i) => ids.includes(i.id))),
  createIssue: readOnly,
  updateIssue: readOnly,
  createComment: readOnly,
  updateComment: () => Effect.void,
  deleteComment: () => Effect.void,
  resolveComment: () => Effect.void,
  unresolveComment: () => Effect.void,
  createRelation: readOnly,
  deleteRelation: () => Effect.void,
  createLink: readOnly,
  deleteLink: () => Effect.void,
  fileUpload: readOnly,
});
const linearOf = (key: string): LinearApi => {
  if (key === 'lin_api_down') return down(new NetworkLinearError({ message: 'fetch failed' }, []));
  if (key === 'lin_api_none') return fakeLinear([]);
  if (!key.startsWith('lin_api_test')) {
    return down(new AuthenticationLinearError({ message: 'Authentication required' }, []));
  }
  return fakeLinear([
    { id: 't-prod', key: 'PROD', name: 'Product', issues: 340 },
    { id: 't-web', key: 'WEB', name: 'Website', issues: 58 },
  ]);
};
const edge = Layer.mergeAll(
  FilesConfig.layer('/tmp/docket-files'),
  LinearKeysService.layer('/tmp/docket-secrets'),
  Layer.succeed(LinearClient, { api: linearOf }),
);

const cluster = clusterOf(
  [
    ['admin', ADMIN],
    ['sara', SARA],
    ['lab', SARA],
  ],
  [ADMIN],
  'none',
);
// The service as one reset leaves it: its features' services hold the database, so a reset builds a new service
// and its app; the server below hands every request to the current one.
const serviceOf = (jobs: Jobs) => {
  const base = { db: openDb(''), now: Date.now, cluster: () => cluster, log: logger('docket') };
  const services = servicesFor(base, jobs, edge);
  return {
    jobs,
    ctx: ctxOf(base, services),
    app: Effect.runSync(
      Effect.provideContext(
        buildApp({ trust: () => ({ key: undefined, publishedOwner: ADMIN, allowNone: true }) }),
        services,
      ),
    ),
  };
};
let { jobs: current, ctx, app } = serviceOf(new Jobs());

interface Made {
  message: string;
  issue: { id: string } | null;
}

async function act(as: string, path: string, body: Record<string, unknown>): Promise<Made> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/docket/${path}`,
    headers: { 'x-agentlab-user': as },
    payload: body,
  });
  if (res.statusCode !== 200) throw new Error(`${path} as ${as}: ${res.body}`);
  return res.json<Made>();
}

async function issue(as: string, body: Record<string, unknown>): Promise<string> {
  const made = await act(as, 'create-issue', body);
  if (!made.issue) throw new Error(`no issue made: ${made.message}`);
  return made.issue.id;
}

// A board's status or project by its name, as its owner sees the board.
async function idOf(as: string, board: string, what: 'statuses' | 'projects', name: string): Promise<string> {
  const res = await app.inject({ url: `/api/docket/board?board=${board}`, headers: { 'x-agentlab-user': as } });
  const found = res.json<Record<typeof what, { id: string; name: string }[]>>()[what].find((s) => s.name === name);
  if (!found) throw new Error(`no ${name} in ${board}'s ${what}`);
  return found.id;
}

const day = (n: number) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
const agentAdmin = { kind: 'agent', agent: 'admin' } as const;
type Step = Omit<Parameters<typeof report>[2], 'runId' | 'atMs'>;

// Starts an issue's run on agent admin and moves it through `steps` as the agent would report them.
async function run(id: string, steps: Step[]): Promise<void> {
  await act(ADMIN, 'start', { issue: id });
  const runId = ctx.runs.idsOf(id, 1)[0] ?? '';
  for (const step of steps) await report(ctx, 'admin', { ...step, runId, atMs: Date.now() });
}

async function seed(jobs: Jobs): Promise<void> {
  ctx.companions.setCompanions(
    'admin',
    ['search_issues', 'get_issue', 'comment'],
    [{ handle: 'qa', displayName: 'QA', tools: ['search_issues', 'get_issue', 'comment'], bot: '' }],
    [
      { folder: 'app', github: 'example/app' },
      { folder: 'notes', github: '' },
      { folder: 'website', github: 'example/website' },
    ],
  );
  ctx.companions.setCompanions('sara', ['search_issues', 'get_issue'], []);

  // Engineering: admin's team board, sara a member, the pipeline on with admin's agent working it
  await act(ADMIN, 'create-board', { key: 'ENG', name: 'Engineering', kind: 'team' });
  await act(ADMIN, 'set-member', { board: 'ENG', email: SARA, role: 'member' });
  await act(ADMIN, 'set-labels', {
    board: 'ENG',
    labels: [
      { name: 'api', color: '#4ea7fc' },
      { name: 'ui', color: '#f2994a' },
      { name: 'bug', color: '#eb5757' },
    ],
  });
  await act(ADMIN, 'set-projects', { board: 'ENG', projects: [{ name: 'App', repo: 'example/app' }] });
  await act(ADMIN, 'set-pipeline', { board: 'ENG', pipeline: { on: true, start: 'ask', repo: 'example/app' } });
  await act(ADMIN, 'set-grant', { board: 'ENG', agent: 'admin', level: 'work' });
  const ready = await idOf(ADMIN, 'ENG', 'statuses', 'Ready');
  const done = await idOf(ADMIN, 'ENG', 'statuses', 'Done');
  const project = await idOf(ADMIN, 'ENG', 'projects', 'App');

  const passkey = await issue(ADMIN, {
    board: 'ENG',
    title: 'Sign in with a passkey',
    body: 'Offer a passkey on the sign-in page, and keep the password as a fallback for now.',
    status: ready,
    priority: 2,
    labels: ['ui'],
    estimate: 3,
    due: day(3),
    assignee: { kind: 'person', email: SARA },
  });
  await issue(SARA, {
    board: 'ENG',
    title: 'Passkey: the sign-in sheet',
    parent: passkey,
    priority: 2,
    labels: ['ui'],
  });
  await issue(SARA, { board: 'ENG', title: 'Passkey: recovery codes', parent: passkey, priority: 3 });
  await act(SARA, 'comment', { issue: passkey, body: 'Should the password stay as a fallback?' });
  await act(ADMIN, 'comment', { issue: passkey, body: 'Yes, for one release. @sara can you check Safari on iOS?' });

  const webhooks = await issue(ADMIN, {
    board: 'ENG',
    title: 'Retry failed webhook deliveries with backoff',
    body: 'Deliveries that fail should be retried with exponential backoff, for up to a day.',
    priority: 1,
    labels: ['api'],
    estimate: 5,
    project,
    assignee: agentAdmin,
  });
  await run(webhooks, [
    {
      stage: 'planning',
      detail: 'Wrote a plan',
      ask: {
        kind: 'plan',
        text: '1. A retry queue per endpoint\n2. Backoff from 1 min to 24 h\n3. A test for each step',
      },
    },
  ]);
  await act(SARA, 'comment', { issue: webhooks, body: '@admin the plan looks right to me.' });

  const limits = await issue(ADMIN, {
    board: 'ENG',
    title: 'Rate-limit the public API',
    priority: 2,
    labels: ['api'],
    estimate: 3,
    project,
    assignee: agentAdmin,
  });
  await run(limits, [
    { stage: 'planning', detail: '', picked: 'Picked app: the issue names src/api/limits.ts, which is there' },
    { stage: 'working', detail: 'Adding a token bucket per key' },
    {
      stage: 'pr_open',
      detail: 'Opened a pull request',
      pr: { repo: 'example/app', number: 42, url: 'https://github.com/example/app/pull/42' },
    },
    {
      stage: 'reviewing',
      detail: 'Review passed',
      ask: { kind: 'merge', text: 'The review passed and its checks are green.' },
    },
  ]);

  const flaky = await issue(ADMIN, {
    board: 'ENG',
    title: 'Fix the flaky upload test',
    status: ready,
    priority: 2,
    labels: ['bug'],
    project,
    assignee: { kind: 'agent', agent: 'admin', companion: 'qa' },
  });
  jobs.failed.push({
    view: {
      queue: 'docket',
      id: 'call-1',
      name: 'dispatch',
      title: 'Start admin’s work',
      state: 'failed',
      attempt: 8,
      attempts: 8,
      nextTryAt: null,
      failedReason: 'admin isn’t reachable right now',
      progress: null,
      createdAt: Date.now() - 3_600_000,
      finishedAt: Date.now() - 600_000,
    },
    issue: flaky,
    agent: 'admin',
    person: '',
    data: undefined,
  });

  const dark = await issue(SARA, {
    board: 'ENG',
    title: 'Dark mode for the settings page',
    priority: 3,
    labels: ['ui'],
  });
  await act(SARA, 'relate', { issue: dark, type: 'blocked_by', to: passkey });
  await issue(ADMIN, { board: 'ENG', title: 'Search issues by their Linear key', priority: 4, estimate: 1 });
  const csv = await issue(ADMIN, { board: 'ENG', title: 'Export issues as CSV', priority: 3, labels: ['api'] });
  await act(ADMIN, 'move-issue', { issue: csv, status: done });

  // Design: sara's team board, admin only a viewer
  await act(SARA, 'create-board', { key: 'DES', name: 'Design', kind: 'team' });
  await act(SARA, 'set-member', { board: 'DES', email: ADMIN, role: 'viewer' });
  const designReady = await idOf(SARA, 'DES', 'statuses', 'Ready');
  await issue(SARA, { board: 'DES', title: 'A new icon set', status: designReady, priority: 2, due: day(10) });
  await issue(SARA, { board: 'DES', title: 'Onboarding illustrations', priority: 3 });

  // sara's private board: admin sees how much is on it, never what
  await act(SARA, 'create-board', { key: 'NOTES', name: 'Sara’s notes', kind: 'private' });
  await issue(SARA, { board: 'NOTES', title: 'Ask about the offsite dates' });
}

// a fresh service: its database and queue new, then seeded unless asked for none (the old app, a throwaway's, is left)
async function reset(empty: boolean): Promise<void> {
  const jobs = new Jobs();
  ({ jobs: current, ctx, app } = serviceOf(jobs));
  mount(app);
  await app.ready();
  if (!empty) await seed(jobs);
}

// the test routes of one app
function mount(app: FastifyInstance): void {
  app.post('/test/reset', async (req) => {
    await reset((req.body as { empty?: boolean } | undefined)?.empty === true);
    return { ok: true };
  });

  // A board the size of a busy team's, for the hub's speed checks: { count } issues on BIG (default 1,000), { working }
  // of them admin's in progress (default 45), the rest admin's, sara's or no one's across every status.
  const WORDS = [
    'checkout',
    'invoices',
    'search',
    'webhooks',
    'sign-in',
    'settings',
    'uploads',
    'billing',
    'emails',
    'export',
  ];
  const DOINGS = [
    'Fix',
    'Speed up',
    'Redesign',
    'Test',
    'Document',
    'Retry',
    'Cache',
    'Rate-limit',
    'Translate',
    'Audit',
  ];
  const ESTIMATES = [1, 2, 3, 5, 8];
  app.post('/test/many', async (req) => {
    const b = (req.body ?? {}) as { count?: number; working?: number; done?: number };
    const count = b.count ?? 1000;
    const working = b.working ?? 45;
    await act(ADMIN, 'create-board', { key: 'BIG', name: 'Platform', kind: 'team' });
    await act(ADMIN, 'set-member', { board: 'BIG', email: SARA, role: 'member' });
    // admin's agent works here too, so To do's rows hand off with a swipe
    await act(ADMIN, 'set-grant', { board: 'BIG', agent: 'admin', level: 'work' });
    await act(ADMIN, 'set-labels', {
      board: 'BIG',
      labels: [
        { name: 'api', color: '#4ea7fc' },
        { name: 'ui', color: '#f2994a' },
        { name: 'bug', color: '#eb5757' },
      ],
    });
    const status = Object.fromEntries(
      await Promise.all(
        ['Backlog', 'Ready', 'Working', 'Review', 'Done'].map(async (s) => [
          s,
          await idOf(ADMIN, 'BIG', 'statuses', s),
        ]),
      ),
    ) as Record<string, string>;
    const labels = ['api', 'ui', 'bug'];
    // done: that many more of admin's, all Done (a long Done group in To do)
    for (let n = 0; n < count + (b.done ?? 0); n++) {
      const mine = n < working || n >= count;
      const at =
        n >= count
          ? 'Done'
          : mine
            ? n % 4 === 0
              ? 'Review'
              : 'Working'
            : (['Backlog', 'Ready', 'Working', 'Backlog', 'Done'][n % 5] ?? 'Backlog');
      // the others' work in progress is sara's, so admin's To do holds exactly `working` in progress
      const who = mine || (at !== 'Working' && n % 3 === 0) ? ADMIN : at === 'Working' || n % 3 === 1 ? SARA : '';
      const assignee = who ? { kind: 'person', email: who } : null;
      const id = await issue(ADMIN, {
        board: 'BIG',
        title: `${DOINGS[n % DOINGS.length]} the ${WORDS[(n * 7) % WORDS.length]} flow, part ${n + 1}`,
        body: 'Steps to reproduce, what should happen and what does.\n\n- one\n- two',
        status: status[at === 'Done' ? 'Ready' : at],
        priority: n % 5,
        labels: [labels[n % 3]],
        estimate: n % 2 ? ESTIMATES[n % ESTIMATES.length] : undefined,
        due: n % 6 === 0 ? day((n % 20) - 5) : undefined,
        ...(assignee ? { assignee } : {}),
      });
      if (at === 'Done') await act(ADMIN, 'move-issue', { issue: id, status: status['Done'] });
    }
    return { ok: true };
  });

  // { count } issues on ENG closed { days } ago (default 60, 30): older than the board's window, so it pages them.
  app.post('/test/old-closed', async (req) => {
    const b = (req.body ?? {}) as { count?: number; days?: number };
    const done = await idOf(ADMIN, 'ENG', 'statuses', 'Done');
    const ids: string[] = [];
    for (let n = 0; n < (b.count ?? 60); n++) {
      const id = await issue(ADMIN, { board: 'ENG', title: `Old closed issue ${n + 1}` });
      await act(ADMIN, 'move-issue', { issue: id, status: done });
      ids.push(id);
    }
    // closed one minute apart, the first the newest
    const at = Date.now() - (b.days ?? 30) * DAY;
    for (const [n, id] of ids.entries())
      ctx.db
        .update(issues)
        .set({ entered: at - n * 60_000 })
        .where(eq(issues.id, id))
        .run();
    return { ok: true };
  });

  // What agent admin reports of an issue's run, as its pipeline would: { issue (its key), stage, halt, detail }.
  app.post('/test/report', async (req) => {
    const b = req.body as Step & { issue: string };
    const runId = ctx.runs.idsOf(ctx.issues.find(b.issue)?.id ?? '', 1)[0] ?? '';
    await report(ctx, 'admin', { ...b, runId, atMs: Date.now() });
    return { ok: true };
  });

  // An issue's run queued on agent admin, as its pipeline would report it: { issue (its key), wait, ago (ms since its
  // last word: QUEUED_STUCK_MS and up leaves one nothing holds stuck) }; it is given to the agent and its run started
  // first when it has none.
  app.post('/test/queue', async (req) => {
    const b = req.body as { issue: string; wait?: RunWait; ago?: number };
    let found = ctx.issues.find(b.issue);
    if (!found) return { ok: false };
    if (found.assignee?.kind !== 'agent') await act(ADMIN, 'edit-issue', { issue: found.id, assignee: agentAdmin });
    if (!ctx.runs.idsOf(found.id, 1)[0]) await act(ADMIN, 'start', { issue: found.id });
    found = ctx.issues.find(b.issue);
    const runId = ctx.runs.idsOf(found?.id ?? '', 1)[0] ?? '';
    await report(ctx, 'admin', {
      runId,
      stage: 'queued',
      detail: 'attempt 1',
      atMs: Date.now(),
      ...(b.wait ? { wait: b.wait } : {}),
    });
    ctx.db
      .update(runView)
      .set({ updatedMs: Date.now() - (b.ago ?? 0) })
      .where(eq(runView.id, runId))
      .run();
    return { ok: true };
  });

  // The import as its job would go: { state, done, total, reason }; completed pulls the fake team's issues for real.
  app.post('/test/import', async (req) => {
    const jobs = current;
    const board = jobs.imports.at(-1)?.board;
    const b = req.body as { state: JobView['state']; done?: number; total?: number; reason?: string };
    if (!jobs.importView || !board) return { ok: false };
    if (b.state === 'completed') await Effect.runPromise(ctx.services.linear.runImport(board, true, () => Effect.void));
    jobs.importView = {
      ...jobs.importView,
      state: b.state,
      progress: b.total === undefined ? jobs.importView.progress : { done: b.done ?? 0, total: b.total },
      failedReason: b.reason ?? null,
      finishedAt: b.state === 'completed' || b.state === 'failed' ? Date.now() : null,
    };
    return { ok: true };
  });
}

await reset(false);
const port = Number(process.env['DOCKET_PORT'] ?? 8080);
createServer((req, res) => {
  app.routing(req, res);
}).listen(port, '127.0.0.1');
console.log(`throwaway docket on http://127.0.0.1:${port}`);
