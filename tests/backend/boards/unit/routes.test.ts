// People's routes as the hub forwards them: the viewer comes from the gate's proof (checked here), every call is
// scoped to the boards they are on, admins get counts of the others and never their contents, and the jobs API shows
// each person only what is theirs to see.
import { afterAll, describe, expect, test } from 'bun:test';
import { Refused } from '@agentlab/core/docket';
import { proof } from '@agentlab/platform/auth';
import { AuthenticationLinearError } from '@linear/sdk';
import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readEnv, trustOf } from '#backend/src/entry/docket.ts';
import { createBoard, setGrant, setPipeline } from '#tests/backend/support/docket/legacy/boards.ts';
import { createIssue, moveIssue, saveLink } from '#tests/backend/support/docket/legacy/issues.ts';
import { FilesConfig } from '#backend/src/features/files/index.ts';
import { issues } from '#backend/src/features/issues/index.ts';
import { LinearClient, LinearKeysService, type LinearApi } from '#backend/src/features/linear/index.ts';
import { report, runOf } from '#tests/backend/support/docket/runs.ts';
import { down } from '#tests/backend/support/docket/linear-fake.ts';
import { ADA, OMAR, SARA, person, teamBoard, world, type World } from '#tests/backend/support/docket/helpers.ts';
import { clusterOf } from '#tests/backend/support/docket/memory.ts';

const KEY = new Uint8Array(32).fill(7);

const secretFolders: string[] = [];
afterAll(() => {
  for (const dir of secretFolders) rmSync(dir, { recursive: true, force: true });
});

function app(w: World): FastifyInstance {
  return w.app({ trust: () => ({ key: KEY, publishedOwner: '', allowNone: false }) });
}

function as(email: string): Record<string, string> {
  return { 'x-agentlab-user': email, 'x-agentlab-proof': proof(KEY, email, '', '') };
}

async function get(a: FastifyInstance, url: string, headers: Record<string, string>) {
  const res = await a.inject({ method: 'GET', url, headers });
  return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
}

async function post(a: FastifyInstance, url: string, headers: Record<string, string>, payload: unknown) {
  const res = await a.inject({ method: 'POST', url, headers, payload: payload as Record<string, unknown> });
  return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
}

describe('who is asking', () => {
  test('only with the gate’s proof; a forged or missing one is refused', async () => {
    const w = world();
    const a = app(w);
    expect((await get(a, '/api/docket/boards', {})).status).toBe(401);
    const forged = { 'x-agentlab-user': SARA, 'x-agentlab-proof': proof(new Uint8Array(32), SARA, '', '') };
    expect((await get(a, '/api/docket/boards', forged)).status).toBe(401);
    const signedAsOmar = { 'x-agentlab-user': SARA, 'x-agentlab-proof': proof(KEY, OMAR, '', '') };
    expect((await get(a, '/api/docket/boards', signedAsOmar)).status).toBe(401);
    const ok = await get(a, '/api/docket/boards', as(SARA));
    expect(ok.status).toBe(200);
    expect(ok.body['me']).toEqual({ email: SARA, handle: 'sara', name: 'Sara' });
  });

  test("a published port's person, with no sign-in, only on the listener for it: never on the one agents reach", async () => {
    const w = world();
    const env = { ...readEnv({ DOCKET_PUBLISHED_OWNER: SARA }), allowNone: false };
    const listener = (published: boolean): FastifyInstance => w.app({ trust: () => trustOf(env, KEY, published) });
    // a companion on an agent's network, with no headers
    expect((await get(listener(false), '/api/docket/boards', {})).status).toBe(401);
    const create = { board: 'ENG', title: 'As the owner' };
    expect((await post(listener(false), '/api/docket/create-issue', {}, create)).status).toBe(401);
    const published = await get(listener(true), '/api/docket/boards', {});
    expect(published.status).toBe(200);
    expect(published.body['me']).toEqual({ email: SARA, handle: 'sara', name: 'Sara' });
  });
});

describe('scope', () => {
  test('a board and its issues are only for its members; others are told they do not exist', async () => {
    const w = world();
    const board = await teamBoard(w);
    await createIssue(w.ctx, person(SARA), board, { title: 'Team work' });
    createBoard(w.ctx, person(SARA), 'private', 'ME', 'Mine');
    const a = app(w);
    expect((await get(a, '/api/docket/board?board=ENG', as(OMAR))).status).toBe(200);
    expect((await get(a, '/api/docket/issue?ref=ENG-1', as(OMAR))).body).toMatchObject({
      issue: { identifier: 'ENG-1', title: 'Team work', subscribed: false },
    });
    expect(await get(a, '/api/docket/board?board=ME', as(OMAR))).toEqual({
      status: 404,
      body: { error: 'No such board.' },
    });
    expect((await get(a, '/api/docket/issue?ref=ENG-1', as(ADA))).status).toBe(404);
    const made = await post(a, '/api/docket/create-issue', as(ADA), { board: 'ENG', title: 'Sneak' });
    expect(made.status).toBe(404);
  });

  test('archived issues are listed for the board’s people and come back with unarchive', async () => {
    const w = world();
    const board = await teamBoard(w);
    await createIssue(w.ctx, person(SARA), board, { title: 'Old' });
    const a = app(w);
    expect((await post(a, '/api/docket/archive-issue', as(OMAR), { issue: 'ENG-1' })).status).toBe(200);
    const listed = await get(a, '/api/docket/archived?board=ENG', as(OMAR));
    expect(listed.body).toMatchObject({ issues: [{ identifier: 'ENG-1', title: 'Old', by: 'Omar', linear: false }] });
    expect((await get(a, '/api/docket/archived?board=ENG', as(ADA))).status).toBe(404);
    const back = await post(a, '/api/docket/unarchive-issue', as(SARA), { issue: 'ENG-1' });
    expect(back).toMatchObject({
      status: 200,
      body: { message: 'Back on the board.', issue: { identifier: 'ENG-1', archived: false } },
    });
    expect((await get(a, '/api/docket/archived?board=ENG', as(SARA))).body).toEqual({ issues: [] });
  });

  test('a stopped run’s card answers with its chats’ halt, on the issue and on its board', async () => {
    const w = world();
    const made = await teamBoard(w);
    const board = { ...made, pipeline: await setPipeline(w.ctx, person(SARA), made.id, { repo: 'acme/app' }) };
    const ready = w.ctx.boards.statuses(board.id).find((s) => s.role === 'ready')?.id ?? '';
    await createIssue(w.ctx, person(OMAR), board, {
      title: 'R',
      assignee: { kind: 'agent', agent: 'omar' },
      status: ready,
    });
    const a = app(w);
    expect((await post(a, '/api/docket/stop', as(OMAR), { issue: 'ENG-1' })).status).toBe(200);
    const halt = { stage: 'stopping', halt: { state: 'requesting', why: '' } };
    expect(await get(a, '/api/docket/issue?ref=ENG-1', as(OMAR))).toMatchObject({ status: 200, body: { issue: halt } });
    expect(await get(a, '/api/docket/board?board=ENG', as(OMAR))).toMatchObject({
      status: 200,
      body: { issues: [halt] },
    });
  });

  test('admins get counts of boards they are not on, private ones named by their person only', async () => {
    const w = world();
    const board = await teamBoard(w);
    await createIssue(w.ctx, person(SARA), board, { title: 'Secret plan' });
    createBoard(w.ctx, person(OMAR), 'private', 'OM', 'Omar’s own');
    const a = app(w);
    const seen = await get(a, '/api/docket/boards', as(ADA));
    expect(seen.body['boards']).toEqual([]);
    const others = seen.body['others'] as { id: string; kind: string; label: string; counts: unknown }[];
    expect(others.map((o) => [o.kind, o.label])).toEqual([
      ['team', 'ENG Engineering'],
      ['private', 'Omar’s private board'],
    ]);
    expect(others[0]).toEqual({
      id: board.id,
      kind: 'team',
      label: 'ENG Engineering',
      counts: { open: 1, ready: 0, working: 0, review: 0, waiting: 0 },
    });
    expect(Object.keys(others[1] ?? {}).sort()).toEqual(['counts', 'id', 'kind', 'label']);
    expect(JSON.stringify(seen.body)).not.toContain('Secret plan');
    expect((await get(a, '/api/docket/boards', as(OMAR))).body['others']).toEqual([]); // not an admin
  });

  test('a change answers with the issue’s card, or why not', async () => {
    const w = world();
    await teamBoard(w);
    const a = app(w);
    const made = await post(a, '/api/docket/create-issue', as(OMAR), { board: 'ENG', title: 'New one', priority: 2 });
    expect(made).toMatchObject({ status: 200, body: { message: 'Made ENG-1.', issue: { title: 'New one' } } });
    const bad = await post(a, '/api/docket/edit-issue', as(OMAR), { issue: 'ENG-1', priority: 9 });
    expect(bad.status).toBe(400);
    const wrong = await post(a, '/api/docket/edit-issue', as(OMAR), { issue: 'ENG-1', estimate: 4 });
    expect(wrong.status).toBe(400);
    expect(String(wrong.body['error'])).toContain('An estimate is one of');
    const said = await post(a, '/api/docket/comment', as(SARA), { issue: 'ENG-1', body: 'Nice @omar' });
    expect(said.body['message']).toBe('Commented.');
    const thread = ((await get(a, '/api/docket/issue?ref=ENG-1', as(SARA))).body['comments'] as { id: string }[])[0];
    const resolved = await post(a, '/api/docket/resolve-thread', as(SARA), { comment: thread?.id, resolved: true });
    expect(resolved.body['message']).toBe('Resolved.');
    const shown = (await get(a, '/api/docket/issue?ref=ENG-1', as(SARA))).body['comments'] as { resolved: number }[];
    expect(shown[0]?.resolved).toBeGreaterThan(0);
    expect((await get(a, '/api/docket/inbox', as(OMAR))).body['unread']).toBe(2); // the invite and the mention
    expect((await get(a, '/api/docket/needs', as(OMAR))).body).toMatchObject({ unread: 2, asks: [], failed: [] });
    // one notice read and dismissed, by its person alone
    const [mention] = (await get(a, '/api/docket/needs', as(OMAR))).body['notices'] as { id: number; kind: string }[];
    expect(mention?.kind).toBe('mention');
    expect((await post(a, '/api/docket/mark-notice', as(SARA), { notice: mention?.id, read: true })).status).toBe(404);
    expect((await post(a, '/api/docket/mark-notice', as(OMAR), { notice: mention?.id, read: true })).status).toBe(200);
    expect((await get(a, '/api/docket/needs', as(OMAR))).body).toMatchObject({ unread: 1 });
    expect((await post(a, '/api/docket/mark-notice', as(OMAR), { notice: mention?.id, read: false })).status).toBe(200);
    // an issue that is gone (a page open from before it was deleted) reads nothing
    await post(a, '/api/docket/read-inbox', as(OMAR), { issue: 'gone0000000000' });
    expect((await get(a, '/api/docket/needs', as(OMAR))).body).toMatchObject({ unread: 2 });
    await post(a, '/api/docket/read-inbox', as(OMAR), {});
    expect((await get(a, '/api/docket/needs', as(OMAR))).body).toMatchObject({ unread: 0 });
    expect((await post(a, '/api/docket/dismiss-notice', as(OMAR), { notice: mention?.id })).status).toBe(200);
    const left = (await get(a, '/api/docket/needs', as(OMAR))).body['notices'] as { kind: string }[];
    expect(left.map((n) => n.kind)).toEqual(['invite']);
  });

  test('a failed run its agent can resume is in its owner’s needs alone; Resume and Dismiss are the owner’s', async () => {
    const w = world();
    const made = await teamBoard(w);
    const board = { ...made, pipeline: await setPipeline(w.ctx, person(SARA), made.id, { repo: 'acme/app' }) };
    const ready = w.ctx.boards.statuses(board.id).find((s) => s.role === 'ready')?.id ?? '';
    const issue = await createIssue(w.ctx, person(OMAR), board, {
      title: 'R',
      assignee: { kind: 'agent', agent: 'omar' },
      status: ready,
    });
    const runId = runOf(w.ctx, issue)?.id ?? '';
    await report(w.ctx, 'omar', { runId, stage: 'failed', atMs: w.clock.now, detail: 'broke', resumable: 'approved' });
    const a = app(w);
    const resumes = [{ issue: 'ENG-1', board: 'ENG', title: 'R', stage: 'failed', kind: 'approved', agent: 'omar' }];
    expect((await get(a, '/api/docket/needs', as(OMAR))).body).toMatchObject({ resumes });
    expect((await get(a, '/api/docket/needs', as(SARA))).body).toMatchObject({ resumes: [] });
    expect(await get(a, '/api/docket/issue?ref=ENG-1', as(OMAR))).toMatchObject({
      body: { issue: { resume: 'approved' } },
    });
    expect((await post(a, '/api/docket/resume', as(SARA), { issue: 'ENG-1' })).status).toBe(403);
    expect((await post(a, '/api/docket/dismiss-resume', as(SARA), { issue: 'ENG-1' })).status).toBe(403);
    expect((await post(a, '/api/docket/dismiss-resume', as(OMAR), { issue: 'ENG-1' })).status).toBe(200);
    expect((await get(a, '/api/docket/needs', as(OMAR))).body).toMatchObject({ resumes: [] });
    expect((await post(a, '/api/docket/resume', as(OMAR), { issue: 'ENG-1' })).status).toBe(400); // dismissed: Start it
  });

  test('the tools route lists every tool and the viewer’s own agents’ sets only', async () => {
    const w = world();
    const board = await teamBoard(w);
    await setGrant(w.ctx, person(OMAR), board.id, 'omar', 'read');
    const a = app(w);
    const seen = await get(a, '/api/docket/tools', as(OMAR));
    expect((seen.body['agents'] as { agent: string }[]).map((x) => x.agent)).toEqual(['omar']);
    expect((seen.body['tools'] as unknown[]).length).toBe(11);
  });
});

describe('refusals', () => {
  test('a mention of an agent with no grant answers the error and its one-tap offer', async () => {
    const w = world();
    const board = await teamBoard(w);
    await createIssue(w.ctx, person(SARA), board, { title: 'X' });
    const said = await post(app(w), '/api/docket/comment', as(SARA), { issue: 'ENG-1', body: '@agent look' });
    expect(said.status).toBe(400);
    expect(Refused.parse(said.body)).toEqual({
      error: 'sara can’t see this board yet.',
      offer: { kind: 'grant', board: board.id, key: 'ENG', agent: 'sara', name: 'sara', level: 'work' },
    });
  });
});

describe('jobs', () => {
  test('each person sees and retries only the jobs about what they can see', async () => {
    const w = world();
    const board = await teamBoard(w);
    const issue = await createIssue(w.ctx, person(SARA), board, { title: 'X' });
    const view = (id: string) => ({
      queue: 'docket',
      id,
      name: 'dispatch',
      title: 'Start omar’s work',
      state: 'failed' as const,
      attempt: 8,
      attempts: 8,
      nextTryAt: null,
      failedReason: 'omar isn’t reachable right now',
      progress: null,
      createdAt: 1,
      finishedAt: 2,
    });
    w.jobs.failed.push({ view: view('start-1'), issue: issue.id, agent: 'omar', person: '', data: undefined });
    w.jobs.failed.push({ view: view('notify-9'), issue: '', agent: '', person: SARA, data: undefined });
    const a = app(w);
    const forAda = await get(a, '/api/jobs', as(ADA));
    expect(forAda.body).toEqual({ jobs: [] });
    const forOmar = await get(a, '/api/jobs', as(OMAR));
    expect((forOmar.body['jobs'] as { id: string }[]).map((j) => j.id)).toEqual(['start-1']);
    const ref = (id: string) => ({ queue: 'docket', id });
    expect((await post(a, '/api/jobs/retry', as(OMAR), ref('notify-9'))).status).toBe(404);
    // a call to omar's agent may carry his decision: Sara sees it on her board's issue, only he sends it again
    expect((await post(a, '/api/jobs/retry', as(SARA), ref('start-1'))).status).toBe(403);
    const bySara = await post(a, '/api/docket/retry-job', as(SARA), { issue: 'ENG-1', job: 'start-1' });
    expect(bySara.status).toBe(403);
    expect(w.jobs.retried).toEqual([]);
    expect((await post(a, '/api/jobs/retry', as(OMAR), ref('start-1'))).status).toBe(200);
    expect(w.jobs.retried).toEqual(['start-1']);
    expect((await post(a, '/api/jobs/dismiss', as(SARA), ref('start-1'))).status).toBe(403); // she sees it, not hers
    expect((await post(a, '/api/jobs/dismiss', as(OMAR), ref('start-1'))).status).toBe(200);
    const retried = await post(a, '/api/docket/retry-job', as(SARA), { issue: 'ENG-1', job: 'notify-9' });
    expect(retried.status).toBe(404);
  });
});

describe('a board’s closed issues', () => {
  const DAY = 86_400_000;
  const done = (w: World, board: string) => w.ctx.boards.statuses(board).find((s) => s.type === 'completed')?.id ?? '';
  const ids = (body: Record<string, unknown>) => (body['issues'] as { identifier: string }[]).map((i) => i.identifier);

  test('the board holds the open ones and those closed in the last 14 days; older ones page in, newest first', async () => {
    const w = world();
    const board = await teamBoard(w);
    for (const title of ['Open', 'Closed now', 'Closed long ago', 'Pulled from Linear'])
      await createIssue(w.ctx, person(SARA), board, { title });
    await moveIssue(w.ctx, person(SARA), 'ENG-3', done(w, board.id));
    w.tick(15 * DAY);
    await moveIssue(w.ctx, person(SARA), 'ENG-2', done(w, board.id));
    await moveIssue(w.ctx, person(SARA), 'ENG-4', done(w, board.id));
    // pulled closed today, but Linear last changed it 30 days ago
    const linearSeen = w.ctx.now() - 30 * DAY;
    const four = w.ctx.db.select({ id: issues.id }).from(issues).where(eq(issues.number, 4)).get();
    saveLink(w.ctx, four?.id ?? '', { linearSeen });
    const a = app(w);
    const shown = (await get(a, '/api/docket/board?board=ENG', as(OMAR))).body;
    expect(ids(shown)).toEqual(['ENG-1', 'ENG-2']);
    const since = w.ctx.now() - 14 * DAY;
    expect(shown['closed']).toEqual({ since, older: 2, next: `${since}:` });
    const counted = (shown['statuses'] as { id: string; count: number }[]).find((s) => s.id === done(w, board.id));
    expect(counted?.count).toBe(3); // the closed ones left out still count
    const page = await get(a, '/api/docket/closed?board=ENG&before=' + encodeURIComponent(`${since}:`), as(OMAR));
    expect([ids(page.body), page.body['next']]).toEqual([['ENG-3', 'ENG-4'], '']);
    expect((await get(a, '/api/docket/closed?board=ENG', as(OMAR))).body).toEqual(page.body); // '' : the window's start
    expect((await get(a, '/api/docket/closed?board=ENG', as(ADA))).status).toBe(404);
    expect((await get(a, '/api/docket/closed?board=ENG&before=nope', as(OMAR))).status).toBe(400);
  });

  test('pages of 50 follow each other with no issue twice, also when they closed at the same time', async () => {
    const w = world();
    const board = await teamBoard(w);
    for (let n = 1; n <= 52; n++) {
      await createIssue(w.ctx, person(SARA), board, { title: `Old ${n}` });
      await moveIssue(w.ctx, person(SARA), `ENG-${n}`, done(w, board.id));
      if (n === 26) w.tick(); // half of them closed a second later
    }
    w.tick(15 * DAY);
    const a = app(w);
    const first = (await get(a, '/api/docket/closed?board=ENG', as(SARA))).body;
    expect(ids(first)).toHaveLength(50);
    expect(String(first['next'])).toMatch(/^\d+:.+$/);
    const second = (await get(a, `/api/docket/closed?board=ENG&before=${String(first['next'])}`, as(SARA))).body;
    expect(second['next']).toBe('');
    const all = [...ids(first), ...ids(second)];
    expect(new Set(all).size).toBe(52);
    expect(all.slice(0, 26).every((i) => Number(i.slice(4)) > 26)).toBe(true); // the later half first
  });

  test('the board’s ETag answers a 304 until something on it changes; time passing alone changes nothing', async () => {
    const w = world();
    const board = await teamBoard(w);
    await createIssue(w.ctx, person(SARA), board, { title: 'One' });
    const a = app(w);
    const ask = (headers: Record<string, string>) =>
      a.inject({ method: 'GET', url: '/api/docket/board?board=ENG', headers: { ...as(SARA), ...headers } });
    const first = await ask({});
    const tag = String(first.headers['etag']);
    expect(tag).toBe(`W/"${first.json<{ version: string }>().version}"`);
    w.tick();
    const same = await ask({ 'if-none-match': tag });
    expect([same.statusCode, same.body, same.headers['etag']]).toEqual([304, '', tag]);
    expect((await ask({ 'if-none-match': `"x", ${tag.slice(2)}` })).statusCode).toBe(304); // a strong one in a list
    await createIssue(w.ctx, person(SARA), board, { title: 'Two' });
    const changed = await ask({ 'if-none-match': tag });
    expect(changed.statusCode).toBe(200);
    expect(changed.headers['etag']).not.toBe(tag);
    const omars = await ask({ ...as(OMAR), 'if-none-match': String(changed.headers['etag']) });
    expect(omars.statusCode).toBe(200); // another person's board differs (their me, their companions)
  });
});

describe('importing from Linear', () => {
  test('a key is checked for its teams and a board made from one; the key never comes back, the job only to its importer', async () => {
    const team = { id: 'team-1', key: 'LIN', name: 'Product', issues: 12 };
    const linear = {
      teams: () => Effect.succeed([team]),
      viewer: () => Effect.succeed({ id: 'u-sara', name: 'Sara', email: 'sara@work.example', avatar: '' }),
      states: () => Effect.succeed({ states: [], labels: [] }),
    } as unknown as LinearApi;
    const secrets = mkdtempSync(join(tmpdir(), 'docket-secrets-'));
    secretFolders.push(secrets);
    const edge = Layer.mergeAll(
      FilesConfig.layer('/nonexistent'),
      LinearKeysService.layer(secrets),
      Layer.succeed(LinearClient, {
        api: (key) =>
          key === 'lin_api_good'
            ? linear
            : down(new AuthenticationLinearError({ message: 'Authentication required' }, [])),
      }),
    );
    const w = world(clusterOf(), edge);
    const a = app(w);
    const bad = await post(a, '/api/docket/linear-teams', as(SARA), { key: 'lin_api_bad' });
    expect(bad.status).toBe(400);
    expect(String(bad.body['error'])).toContain('Linear did not accept that key.');
    const teams = await post(a, '/api/docket/linear-teams', as(SARA), { key: 'lin_api_good' });
    expect(teams).toEqual({ status: 200, body: { teams: [team] } });
    const made = await post(a, '/api/docket/linear-import', as(SARA), {
      key: 'lin_api_good',
      team: 'LIN',
      kind: 'private',
      name: 'Product',
    });
    expect(made.status).toBe(200);
    expect(made.body['board']).toBe('LIN');
    expect(JSON.stringify([bad, teams, made])).not.toContain('lin_api');
    const job = String(made.body['job']);
    expect(job).toStartWith('import-');
    w.jobs.failed.push({
      view: {
        queue: 'docket',
        id: job,
        name: 'linear-import',
        title: 'Import a board from Linear',
        state: 'active',
        attempt: 0,
        attempts: 3,
        nextTryAt: null,
        failedReason: null,
        progress: { done: 4, total: 12 },
        createdAt: 1,
        finishedAt: null,
      },
      issue: '',
      agent: '',
      person: SARA,
      data: undefined,
    });
    const url = `/api/docket/linear-import?job=${job}`;
    expect((await get(a, url, as(SARA))).body).toMatchObject({ job: { progress: { done: 4, total: 12 } } });
    expect((await get(a, url, as(OMAR))).status).toBe(404);
  });
});
