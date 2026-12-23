import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Queue } from 'bullmq';
import Fastify, { type FastifyInstance } from 'fastify';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { add } from '@agentlab/platform/queue';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { release, useCompanions } from '#backend/src/features/chats/index.ts';
import { loginChangedAt } from '#backend/src/features/sign-ins/index.ts';
import * as companions from '#backend/src/features/companions/utils/records.ts';
import { eq } from 'drizzle-orm';
import { Effect } from 'effect';
import type { Stage } from '@agentlab/core/docket-model';
import { chats, handovers, runs } from '#tests/support/accounts/tables.ts';
import { dispatch, savedAt } from '#tests/support/accounts/world.ts';
import { appFeaturesOf, chatsRoutesOf, featuresOf } from '#tests/support/accounts/layers.ts';
import { MIGRATIONS } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';
import { fakeT3Mcp, t3Sessions, testCtx, type FakeMcp, type TestCtx } from '#tests/support/accounts/agent.ts';
import { writeProjects, writeRuns, writeThreads } from '#tests/support/accounts/t3-fixture.ts';
import { resetTiers } from '#packages/t3/src/tiers.ts';
import { CLAUDE, CODEX, listing, manifestFile, tiersOf } from '#tests/support/t3-models.ts';

const stops: (() => void)[] = [];
beforeEach(() => {
  useCompanions(companions);
});
afterEach(() => {
  useCompanions(undefined);
  resetTiers();
  for (const stop of stops.splice(0)) stop();
});

const companionOf = (ctx: TestCtx, key: string) =>
  Effect.runSync(chatsRoutesOf(ctx, () => Promise.resolve([])).rules.companionOf(key));

const KEY = { 'x-agent-key': 's3cret' }; // leafy's
const SAGE = { 'x-agent-key': 'sage-key' };

function companionKeys(ctx: TestCtx, keys: Record<string, string>): void {
  mkdirSync(ctx.paths.bridgeKeys, { recursive: true });
  for (const [name, key] of Object.entries(keys)) writeFileSync(join(ctx.paths.bridgeKeys, `${name}.key`), `${key}\n`);
}

async function bridged(ctx: TestCtx, mcp?: FakeMcp, pausedUntil?: number) {
  companionKeys(ctx, { leafy: 's3cret', sage: 'sage-key' });
  if (mcp) ctx.env.t3Mcp = mcp.url;
  t3Sessions(ctx.sh);
  const { db, close } = openMigrated(join(ctx.paths.state, 'runs.db'), MIGRATIONS.accounts);
  stops.push(close);
  const added: unknown[] = [];
  const agentQueue = {
    name: 'agent',
    add: (...a: unknown[]) => Promise.resolve(added.push(a)),
    toKey: (k: string) => `agentlab:agent:${k}`,
    // nothing cancelled
    backend: { client: Promise.resolve({ hget: () => Promise.resolve(null), hgetall: () => Promise.resolve({}) }) },
  } as unknown as Queue;
  const features = featuresOf(db, agentQueue, ctx.t3.client(), ctx);
  const app: FastifyInstance = Fastify();
  useContracts(app);
  chatsRoutesOf(ctx, () => Promise.resolve([]), undefined, pausedUntil).bridge.routes(app, {
    features,
    releasing: async (thread) => {
      await add(agentQueue, release, { thread }, { jobId: `release-${thread.replaceAll(':', '_')}` });
    },
    changedAt: () => loginChangedAt(ctx),
  });
  await app.ready();
  stops.push(() => void app.close());
  const post = async (url: string, payload: unknown = {}, headers: Record<string, string> = KEY) => {
    const res = await app.inject({ method: 'POST', url, payload: payload as Record<string, unknown>, headers });
    return { status: res.statusCode, body: res.json<Record<string, unknown>>() };
  };
  // chats leafy started through the bridge
  const own = (...threads: string[]) => {
    for (const threadId of threads)
      db.insert(chats).values({ threadId, purpose: 'bridge', companionId: 'leafy', createdMs: 1 }).run();
  };
  // a chat Docket opened for a mention to companion record `personaId`
  const granted = (threadId: string, personaId: string) =>
    db.insert(chats).values({ threadId, purpose: 'mention', personaId, createdMs: 1 }).run();
  return { app, db, features, post, added, own, granted };
}

function t3Settings(ctx: TestCtx, settings: Record<string, unknown>): void {
  mkdirSync(dirname(ctx.paths.t3Settings), { recursive: true });
  writeFileSync(ctx.paths.t3Settings, JSON.stringify(settings));
}

const OPUS = { instanceId: 'claudeAgent', model: 'claude-opus-5-5' };
const QUICK = 'claude-haiku-5-5';
const STANDARD = 'claude-sonnet-5-5';
const DEEP = 'claude-opus-5-5';

// T3 with a Claude default: its live listing, its manifest and its settings; resetTiers drops what an earlier test cached.
function claudeT3(ctx: TestCtx): FakeMcp {
  resetTiers();
  const mcp = fakeT3Mcp({ orchestrator_capabilities: () => listing(CLAUDE) });
  stops.push(mcp.stop);
  t3Settings(ctx, {
    defaultModelSelection: OPUS,
    textGenerationModelSelection: { instanceId: 'claudeAgent', model: QUICK },
  });
  writeFileSync(join(ctx.paths.t3Home, 'userdata', 'model-manifest.json'), JSON.stringify(manifestFile(CLAUDE)));
  return mcp;
}

describe('the bridge', () => {
  test("a companion's own key says which it is: none is off, an empty one opens nothing", () => {
    const ctx = testCtx();
    expect(companionOf(ctx, 'anything')).toBe('');
    companionKeys(ctx, { leafy: '', sage: 'sage-key' });
    writeFileSync(join(ctx.paths.bridgeKeys, 'Bad Name.key'), 'odd\n');
    expect(companionOf(ctx, '')).toBe('');
    expect(companionOf(ctx, 'sage-key')).toBe('sage');
    expect(companionOf(ctx, 'odd')).toBe('');
    expect(companionOf(ctx, 'nope')).toBe('');
  });

  test('every route needs a companion key; the shared one of before opens nothing', async () => {
    const ctx = testCtx();
    const { post, own } = await bridged(ctx);
    own('t1');
    writeFileSync(join(ctx.paths.config, 'bridge-key'), 'old-shared\n');
    for (const key of ['nope', 'old-shared', '']) {
      expect(await post('/api/t3/stop', { thread: 't1' }, { 'x-agent-key': key })).toEqual({
        status: 403,
        body: { error: 'not a companion of this agent' },
      });
    }
  });

  test("a companion reaches only the chats it started or Docket granted it, never another's or the agent's own", async () => {
    const ctx = testCtx();
    const sage = companions.save(ctx, { name: 'Sage', container: 'sage' });
    const mcp = fakeT3Mcp({});
    stops.push(mcp.stop);
    const { post, own, granted, db } = await bridged(ctx, mcp);
    own('leafy-chat');
    granted('sage-mention', sage.id);
    const refused = { status: 403, body: { error: 'not a chat this companion started' } };
    for (const [path, extra] of [
      ['/api/t3/send', { message: 'hi' }],
      ['/api/t3/respond', { message: 'yes' }],
      ['/api/t3/stop', {}],
      ['/api/t3/archive', {}],
      ['/api/t3/release', {}],
      ['/api/t3/settle', {}],
      ['/api/t3/escalate', {}],
    ] as const) {
      // leafy's chat and the owner's own chat (no record): never sage's
      expect(await post(path, { thread: 'leafy-chat', ...extra }, SAGE)).toEqual(refused);
      expect(await post(path, { thread: 'owner-chat', ...extra }, SAGE)).toEqual(refused);
      expect(await post(path, { thread: 'sage-mention', ...extra }, KEY)).toEqual(refused);
    }
    expect(mcp.calls).toEqual([]);
    expect((await post('/api/t3/archive', { thread: 'sage-mention' }, SAGE)).status).toBe(200);
    expect((await post('/api/t3/archive', { thread: 'leafy-chat' })).status).toBe(200);
    expect(
      db
        .select()
        .from(chats)
        .all()
        .map((c) => [c.threadId, c.archivedMs !== null]),
    ).toEqual([
      ['leafy-chat', true],
      ['sage-mention', true],
    ]);
  });

  test("a companion starts chats as itself only, and another's request id is not its own", async () => {
    const ctx = testCtx();
    let n = 0;
    ctx.sh.answer = (argv) => {
      if (argv[1] !== 'thread') return undefined;
      n += 1;
      return { code: 0, stdout: JSON.stringify({ threadId: `t${n}` }), stderr: '' };
    };
    const { post, db } = await bridged(ctx);
    expect(await post('/api/t3/start', { requestId: 'r1', message: 'hi', companion: 'sage' })).toEqual({
      status: 403,
      body: { error: 'a companion starts chats as itself' },
    });
    expect((await post('/api/t3/start', { requestId: 'r1', message: 'hi', companion: 'leafy' })).body).toEqual({
      threadId: 't1',
    });
    expect((await post('/api/t3/start', { requestId: 'r1', message: 'hi' }, SAGE)).body).toEqual({ threadId: 't2' });
    expect(
      db
        .select()
        .from(chats)
        .all()
        .map((r) => [r.threadId, r.companionId, r.requestId]),
    ).toEqual([
      ['t1', 'leafy', 'leafy/r1'],
      ['t2', 'sage', 'sage/r1'],
    ]);
    expect((await post('/api/t3/send', { thread: 't1', message: 'x' }, SAGE)).status).toBe(403);
  });

  test("respond reads T3's tools, and its answer, stop and archive go as T3's own app sends them", async () => {
    const mcp = fakeT3Mcp({
      t3_pending_request_list: () => ({ requestIds: ['q1'] }),
      t3_pending_request_read: () => ({ questions: [{ id: 'a' }, { id: 'b' }] }),
      'thread.stop': () => new Error('Thread t1 is gone.'),
    });
    stops.push(mcp.stop);
    const ctx = testCtx();
    const { post, own } = await bridged(ctx, mcp);
    own('t1');
    expect(await post('/api/t3/respond', { thread: 't1', message: 'yes' })).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(mcp.calls.at(-1)).toMatchObject({
      tool: 'runtime-request.respond',
      arguments: { threadId: 't1', requestId: 'q1', answers: { a: 'yes', b: 'yes' } },
    });
    const stopped = await post('/api/t3/stop', { thread: 't1' });
    expect(stopped.status).toBe(502);
    expect(String(stopped.body['error'])).toContain('Thread t1 is gone.');
    expect(mcp.calls.at(-1)).toMatchObject({ tool: 'thread.stop', arguments: { threadId: 't1' } });
    expect((await post('/api/t3/archive', { thread: 't1' })).status).toBe(200);
    expect(mcp.calls.at(-1)).toMatchObject({ tool: 'thread.archive', arguments: { threadId: 't1' } });
    // reads on an MCP token, changes on another (T3 takes an MCP token on /mcp only)
    const issued = ctx.sh.execs.filter((e) => e.argv[1] === 'auth' && e.argv[3] === 'issue');
    expect(issued.map((e) => e.argv[e.argv.indexOf('--subject') + 1])).toEqual([
      'mcp-client',
      'agentlab-accounts',
      'agentlab-accounts',
      'agentlab-accounts',
    ]);
    // each call's token is revoked straight after, in the agent's own workspace
    const revoked = ctx.sh.execs.filter((e) => e.argv[1] === 'auth' && e.argv[3] === 'revoke');
    expect(revoked).toHaveLength(4);
    expect(revoked.every((e) => e.opts.cwd === ctx.env.workspace)).toBe(true);
  });

  test("settle goes as T3's own thread.settle, for a chat the companion started", async () => {
    const mcp = fakeT3Mcp({});
    stops.push(mcp.stop);
    const { post, own } = await bridged(testCtx(), mcp);
    own('t1');
    expect(await post('/api/t3/settle', { thread: 't1' })).toEqual({ status: 200, body: { ok: true } });
    expect(mcp.calls.at(-1)).toMatchObject({ tool: 'thread.settle', arguments: { threadId: 't1' } });
  });

  test("unsettle goes as T3's own thread.unsettle, and only for a chat the companion started", async () => {
    const mcp = fakeT3Mcp({});
    stops.push(mcp.stop);
    const { post, own } = await bridged(testCtx(), mcp);
    own('t1');
    expect(await post('/api/t3/unsettle', { thread: 't1' })).toEqual({ status: 200, body: { ok: true } });
    expect(mcp.calls.at(-1)).toMatchObject({ tool: 'thread.unsettle', arguments: { threadId: 't1' } });
    expect((await post('/api/t3/unsettle', { thread: 'other' })).status).toBe(403);
  });

  test('paused says when a usage limit holds the agent until, in epoch seconds, and null when it does not', async () => {
    const get = async (until?: number) => {
      const { app } = await bridged(testCtx(), undefined, until);
      const res = await app.inject({ method: 'GET', url: '/api/t3/paused', headers: KEY });
      return [res.statusCode, res.json<Record<string, unknown>>()];
    };
    expect(await get()).toEqual([200, { until: null }]);
    expect(await get(1_800_000_000_000)).toEqual([200, { until: 1_800_000_000 }]);
  });

  test('a question nobody asked is a 409', async () => {
    const mcp = fakeT3Mcp({ t3_pending_request_list: () => ({ requestIds: [] }) });
    stops.push(mcp.stop);
    const { post, own } = await bridged(testCtx(), mcp);
    own('t1');
    expect((await post('/api/t3/respond', { thread: 't1', message: 'yes' })).status).toBe(409);
  });

  test("a finished review's worktrees are dropped, even while its chat winds down", async () => {
    const ctx = testCtx();
    const review = join(ctx.paths.state, 'review');
    mkdirSync(review, { recursive: true });
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    const at = '2026-12-01T10:00:00.000Z';
    writeThreads(ctx.paths.t3Db, [{ id: 'lead', updated: at, deleted: null, createdBy: 'user', worktree: review }]);
    writeRuns(ctx.paths.t3Db, [{ id: 'r1', thread: 'lead', status: 'running', requested: at, completed: null }]);
    writeProjects(ctx.paths.t3Db, []);
    ctx.sh.answer = (argv, opts) => {
      expect(argv).toEqual(['agent-worktree-remove']);
      expect(opts.env?.['DISCARD']).toBe('1');
      return { code: 0, stdout: 'removed 1 worktrees: review\n', stderr: '' };
    };
    expect(await Effect.runPromise(appFeaturesOf(ctx).chatsTriage.release('lead'))).toBe('removed 1 worktrees: review');
    expect(ctx.sh.execs.at(-1)?.opts.input).toBe(`${review}\n`);
  });

  test('a release needs a chat, and is one job per chat', async () => {
    const { post, added, own } = await bridged(testCtx());
    own('a:b');
    expect((await post('/api/t3/release', {})).status).toBe(400);
    expect(await post('/api/t3/release', { thread: 'a:b' })).toEqual({ status: 200, body: { releasing: 'a:b' } });
    expect(added).toEqual([['release', { thread: 'a:b' }, expect.objectContaining({ jobId: 'release-a_b' })]]);
  });

  test('a start on a tier runs on its model at its default effort; no tier is the default model', async () => {
    const ctx = testCtx();
    const mcp = claudeT3(ctx);
    ctx.sh.answer = (argv) =>
      argv[1] === 'thread' ? { code: 0, stdout: '{"threadId": "t1"}', stderr: '' } : undefined;
    const { post } = await bridged(ctx, mcp);
    expect(await post('/api/t3/start', { requestId: 'j1', project: '/p', message: 'hi', tier: 'standard' })).toEqual({
      status: 200,
      body: { threadId: 't1' },
    });
    const starts = () => ctx.sh.execs.filter((e) => e.argv[1] === 'thread').map((e) => e.argv.slice(2));
    expect(starts().at(-1)).toEqual(['start', '--json', '--provider', 'claudeAgent', '--model', STANDARD, '/p', '-']);
    await post('/api/t3/start', { requestId: 'j2', project: '/p', message: 'hi' });
    expect(starts().at(-1)).toEqual(['start', '--json', '/p', '-']);
    // Leafy's tasks run on the owner's tier for them, and a stored Claude name still means its tier
    await post('/api/t3/start', { requestId: 'j3', project: '/p', message: 'hi', tier: 'leafy' });
    expect(starts().at(-1)?.slice(2, 6)).toEqual(['--provider', 'claudeAgent', '--model', STANDARD]);
    await post('/api/t3/start', { requestId: 'j4', project: '/p', message: 'hi', tier: 'opus' });
    expect(starts().at(-1)?.slice(2, 6)).toEqual(['--provider', 'claudeAgent', '--model', DEEP]);
    expect((await post('/api/t3/start', { requestId: 'j5', message: 'hi', tier: 'fast' })).status).toBe(400);
  });

  test("a start can name the chat's relative effort, set by its model's own option and levels", async () => {
    const ctx = testCtx();
    const mcp = claudeT3(ctx);
    ctx.sh.answer = (argv) =>
      argv[1] === 'thread' ? { code: 0, stdout: '{"threadId": "t1"}', stderr: '' } : undefined;
    const { post } = await bridged(ctx, mcp);
    const starts = () => ctx.sh.execs.filter((e) => e.argv[1] === 'thread').map((e) => e.argv.slice(2));
    const standard = ['start', '--json', '--provider', 'claudeAgent', '--model', STANDARD];
    await post('/api/t3/start', { requestId: 'e1', project: '/p', message: 'hi', tier: 'standard', effort: 'lowest' });
    expect(starts().at(-1)).toEqual([...standard, '--option', 'effort=low', '/p', '-']);
    await post('/api/t3/start', { requestId: 'e2', project: '/p', message: 'hi', tier: 'deep', effort: 'highest' });
    expect(starts().at(-1)).toEqual([
      'start',
      '--json',
      '--provider',
      'claudeAgent',
      '--model',
      DEEP,
      '--option',
      'effort=max',
      '/p',
      '-',
    ]);
    // a stored absolute effort maps to its relative one
    await post('/api/t3/start', { requestId: 'e3', project: '/p', message: 'hi', tier: 'standard', effort: 'high' });
    expect(starts().at(-1)).toEqual([...standard, '--option', 'effort=max', '/p', '-']);
    expect((await post('/api/t3/start', { requestId: 'e4', message: 'hi', effort: 'xhigh' })).status).toBe(400);
  });

  test('a start retried with its request id gets the chat the first one opened', async () => {
    const ctx = testCtx();
    let n = 0;
    ctx.sh.answer = (argv) => {
      if (argv[1] !== 'thread') return undefined;
      n += 1;
      return { code: 0, stdout: JSON.stringify({ threadId: `t${n}` }), stderr: '' };
    };
    const { post } = await bridged(ctx);
    const first = post('/api/t3/start', { requestId: 'job-7', message: 'hi' });
    const again = post('/api/t3/start', { requestId: 'job-7', message: 'hi' });
    expect([(await first).body, (await again).body]).toEqual([{ threadId: 't1' }, { threadId: 't1' }]);
    expect((await post('/api/t3/start', { requestId: 'job-7', message: 'hi' })).body).toEqual({ threadId: 't1' });
    expect((await post('/api/t3/start', { requestId: 'job-8', message: 'hi' })).body).toEqual({ threadId: 't2' });
    expect(n).toBe(2);
  });

  test("a companion bot's chat starts in its role and is granted to it", async () => {
    const ctx = testCtx();
    const maya = companions.save(ctx, { name: 'Maya', role: 'reviewer', prompt: 'Be kind.', container: 'maya-bot' });
    ctx.sh.answer = (argv) =>
      argv[1] === 'thread' ? { code: 0, stdout: '{"threadId": "t9"}', stderr: '' } : undefined;
    const { post, features } = await bridged(ctx);
    companionKeys(ctx, { 'maya-bot': 'maya-key' });
    const MAYA = { 'x-agent-key': 'maya-key' };
    await post('/api/t3/start', { requestId: 'r1', message: 'Review #4', companion: 'maya-bot' }, MAYA);
    expect(ctx.sh.execs.find((e) => e.argv[1] === 'thread')?.opts.input).toBe(
      'You work as Maya. The owner describes your role:\nBe kind.\n\nReview #4',
    );
    expect(await Effect.runPromise(features.chats.speaksFor('t9'))).toBe(maya.id);
    // a companion with no record of its own: the plain message
    await post('/api/t3/start', { requestId: 'r2', message: 'hello' });
    expect(ctx.sh.execs.findLast((e) => e.argv[1] === 'thread')?.opts.input).toBe('hello');
  });

  test("T3 timing out or refusing a start says so, and the chat isn't remembered", async () => {
    const ctx = testCtx();
    ctx.sh.answer = (argv) => (argv[1] === 'thread' ? { code: 124, stdout: '', stderr: '' } : undefined);
    const { post } = await bridged(ctx);
    expect(await post('/api/t3/start', { requestId: 'r1', message: 'x' })).toEqual({
      status: 504,
      body: { error: 't3 timed out' },
    });
    ctx.sh.answer = (argv) => (argv[1] === 'thread' ? { code: 1, stdout: '', stderr: 'db locked' } : undefined);
    const refused = await post('/api/t3/start', { requestId: 'r1', message: 'x' });
    expect([refused.status, String(refused.body['error']).endsWith('db locked')]).toEqual([502, true]);
  });

  test('escalate sets the default', async () => {
    const ctx = testCtx();
    t3Settings(ctx, { defaultModelSelection: OPUS, textGenerationModelSelection: { instanceId: 'codex' } });
    const mcp = fakeT3Mcp({});
    stops.push(mcp.stop);
    const { post, own } = await bridged(ctx, mcp);
    own('t1');
    expect(await post('/api/t3/escalate', { thread: 't1' })).toEqual({ status: 200, body: { ok: true } });
    expect(mcp.calls).toMatchObject([
      { tool: 'thread.model-selection.set', arguments: { threadId: 't1', modelSelection: OPUS } },
    ]);
    expect((await post('/api/t3/escalate', {})).status).toBe(400);
    t3Settings(ctx, {});
    expect(await post('/api/t3/escalate', { thread: 't1' })).toEqual({
      status: 409,
      body: { error: 'no default model' },
    });
  });

  test("triage is one quick call on the agent's own provider, on the owner's triage tier", async () => {
    const ctx = testCtx();
    const mcp = claudeT3(ctx);
    ctx.sh.answer = (argv) => (argv[0] === 'claude' ? { code: 0, stdout: ' urgent \n', stderr: '' } : undefined);
    const { post } = await bridged(ctx, mcp);
    expect(await post('/api/t3/triage', { message: 'is this urgent?' })).toEqual({
      status: 200,
      body: { text: 'urgent' },
    });
    const call = ctx.sh.execs.findLast((e) => e.argv[0] === 'claude');
    expect(call?.argv.slice(0, 6)).toEqual(['claude', '-p', '--model', QUICK, '--effort', 'low']);
    expect([call?.opts.input, call?.opts.cwd]).toEqual(['is this urgent?', '/tmp']);
    expect((await post('/api/t3/triage', { message: 'x'.repeat(80_001) })).status).toBe(400);
  });

  test("triage with images gives Claude one stream-json message with them, read only from the companions' folder", async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'agent-workspace-'));
    stops.push(() => {
      rmSync(workspace, { recursive: true, force: true });
    });
    const ctx = testCtx({ workspace });
    const mcp = claudeT3(ctx);
    const result = { type: 'result', is_error: false, result: ' {"verdict":"clean"} ' };
    ctx.sh.answer = (argv) =>
      argv[0] === 'claude'
        ? { code: 0, stdout: `{"type":"system"}\n${JSON.stringify(result)}\n`, stderr: '' }
        : undefined;
    const folder = join(workspace, '.companion', 'leafy');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'shot.png'), 'png');
    writeFileSync(join(workspace, 'secret.png'), 'png');
    writeFileSync(join(folder, 'notes.txt'), 'text');
    const { post } = await bridged(ctx, mcp);
    const images = [join(folder, 'shot.png')];
    expect(await post('/api/t3/triage', { message: 'check this', images })).toEqual({
      status: 200,
      body: { text: '{"verdict":"clean"}' },
    });
    const call = ctx.sh.execs.findLast((e) => e.argv[0] === 'claude');
    expect(call?.argv).toContain('--input-format');
    expect(call?.argv).toContain('stream-json');
    const sent = JSON.parse(String(call?.opts.input)) as { message: { content: Record<string, unknown>[] } };
    expect(sent.message.content[0]).toEqual({ type: 'text', text: 'check this' });
    expect(sent.message.content[1]).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png' },
    });
    // a file outside the folder, one that is no image, a missing one, and too many are refused, with no call made
    const calls = () => ctx.sh.execs.filter((e) => e.argv[0] === 'claude').length;
    const before = calls();
    for (const refused of [join(workspace, 'secret.png'), join(folder, 'notes.txt'), join(folder, 'none.png')]) {
      expect((await post('/api/t3/triage', { message: 'x', images: [refused] })).status).toBe(502);
    }
    expect(
      (await post('/api/t3/triage', { message: 'x', images: Array.from({ length: 7 }, () => images[0]) })).status,
    ).toBe(400);
    expect(calls()).toBe(before);
  });

  test('triage can run on another tier at a relative effort, for the sizing ladder', async () => {
    const ctx = testCtx();
    const mcp = claudeT3(ctx);
    ctx.sh.answer = (argv) => (argv[0] === 'claude' ? { code: 0, stdout: '{}', stderr: '' } : undefined);
    const { post } = await bridged(ctx, mcp);
    const argv = () => ctx.sh.execs.findLast((e) => e.argv[0] === 'claude')?.argv.slice(0, 6);
    expect(await post('/api/t3/triage', { message: 'size', model: 'standard', effort: 'default' })).toEqual({
      status: 200,
      body: { text: '{}' },
    });
    expect(argv()).toEqual(['claude', '-p', '--model', STANDARD, '--effort', 'high']);
    await post('/api/t3/triage', { message: 'size', model: 'deep', effort: 'highest' });
    expect(argv()).toEqual(['claude', '-p', '--model', DEEP, '--effort', 'max']);
    // a stored Claude name and absolute effort still mean their tier and relative effort
    await post('/api/t3/triage', { message: 'size', model: 'sonnet', effort: 'low' });
    expect(argv()).toEqual(['claude', '-p', '--model', STANDARD, '--effort', 'low']);
    expect((await post('/api/t3/triage', { message: 'x', effort: 'xhigh' })).status).toBe(400);
  });

  test('triage on a Codex default runs codex with that model and reasoning effort', async () => {
    resetTiers();
    const ctx = testCtx();
    const mcp = fakeT3Mcp({ orchestrator_capabilities: () => listing(CODEX) });
    stops.push(mcp.stop);
    t3Settings(ctx, { defaultModelSelection: { instanceId: 'codex', model: CODEX.defaultModel } });
    writeFileSync(join(ctx.paths.t3Home, 'userdata', 'model-manifest.json'), JSON.stringify(manifestFile(CODEX)));
    ctx.sh.answer = (argv) => (argv[0] === 'codex' ? { code: 0, stdout: '', stderr: 'no output file' } : undefined);
    const { post } = await bridged(ctx, mcp);
    await post('/api/t3/triage', { message: 'sort this', model: 'deep', effort: 'highest' });
    const argv = ctx.sh.execs.findLast((e) => e.argv[0] === 'codex')?.argv ?? [];
    expect(argv.slice(argv.indexOf('-m'), argv.indexOf('-m') + 4)).toEqual([
      '-m',
      tiersOf(CODEX).tiers.deep.model,
      '-c',
      'model_reasoning_effort="xhigh"',
    ]);
  });

  test('triage on Codex with images passes each as -i, ahead of the model flags, and the prompt on stdin', async () => {
    resetTiers();
    const workspace = mkdtempSync(join(tmpdir(), 'agent-workspace-'));
    stops.push(() => {
      rmSync(workspace, { recursive: true, force: true });
    });
    const ctx = testCtx({ workspace });
    const mcp = fakeT3Mcp({ orchestrator_capabilities: () => listing(CODEX) });
    stops.push(mcp.stop);
    t3Settings(ctx, { defaultModelSelection: { instanceId: 'codex', model: CODEX.defaultModel } });
    writeFileSync(join(ctx.paths.t3Home, 'userdata', 'model-manifest.json'), JSON.stringify(manifestFile(CODEX)));
    ctx.sh.answer = (argv) => (argv[0] === 'codex' ? { code: 0, stdout: '', stderr: 'no output file' } : undefined);
    const folder = join(workspace, '.companion', 'leafy');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'a.png'), 'png');
    writeFileSync(join(folder, 'b.jpg'), 'jpg');
    const { post } = await bridged(ctx, mcp);
    const images = [join(folder, 'a.png'), join(folder, 'b.jpg')];
    await post('/api/t3/triage', { message: 'look', model: 'deep', effort: 'highest', images });
    const call = ctx.sh.execs.findLast((e) => e.argv[0] === 'codex');
    const argv = call?.argv ?? [];
    const flags = argv.flatMap((a, i) => (a === '-i' ? [argv[i + 1]] : []));
    expect(flags).toEqual(images.map((p) => realpathSync(p)));
    expect(argv.indexOf('-i')).toBeLessThan(argv.indexOf('-m'));
    expect(argv.at(-1)).toBe('-');
    expect(call?.opts.input).toBe('look');
  });

  test("the owner's tiers and settings are read through the bridge", async () => {
    const ctx = testCtx();
    const mcp = claudeT3(ctx);
    const { app } = await bridged(ctx, mcp);
    const got = await app.inject({ method: 'GET', url: '/api/t3/models', headers: KEY });
    expect(got.statusCode).toBe(200);
    const view = got.json<{ tiers: { tiers: Record<string, { model: string }> }; settings: { enabled: boolean } }>();
    expect(Object.values(view.tiers.tiers).map((c) => c.model)).toEqual([QUICK, STANDARD, DEEP]);
    expect(view.settings.enabled).toBe(true);
  });

  test('a hand-over is offered once and answered once', async () => {
    const ctx = testCtx();
    const { app, db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({
        id: 'run1-a1-r0-review',
        runId: 'run1',
        kind: 'review',
        repo: 'o/r',
        number: 4,
        state: 'open',
        createdMs: 1000,
      })
      .run();
    const listed = await app.inject({ method: 'GET', url: '/api/handovers', headers: KEY });
    expect(listed.json()).toEqual({
      items: [{ id: 'run1-a1-r0-review', kind: 'review', repo: 'o/r', number: 4, state: 'open' }],
    });
    const done = { id: 'run1-a1-r0-review', state: 'done', verdict: 'approve', summary: 'fine', url: 'u' };
    expect((await post('/api/handovers/done', done)).status).toBe(200);
    expect((await post('/api/handovers/done', { ...done, verdict: 'changes' })).status).toBe(200);
    const row = db.select().from(handovers).get();
    expect([row?.state, row?.verdict, row?.summary]).toEqual(['done', 'approve', 'fine']);
    expect((await app.inject({ method: 'GET', url: '/api/handovers', headers: KEY })).json()).toEqual({ items: [] });
  });

  test('a hand-over the companion takes is marked taken once, still offered, and answered from there', async () => {
    const ctx = testCtx();
    const { app, db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({ id: 'h1', runId: 'run1', kind: 'review', repo: 'o/r', number: 4, state: 'open', createdMs: 1000 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h1' })).status).toBe(200);
    const taken = db.select().from(handovers).get();
    expect(taken?.state).toBe('taken');
    expect(taken?.takenMs).toBeGreaterThan(1000);
    // taking it again keeps the first time
    expect((await post('/api/handovers/take', { id: 'h1' })).status).toBe(200);
    expect(db.select().from(handovers).get()?.takenMs).toBe(taken?.takenMs ?? null);
    // a companion that lost its job for it finds it again
    expect((await app.inject({ method: 'GET', url: '/api/handovers', headers: KEY })).json()).toEqual({
      items: [{ id: 'h1', kind: 'review', repo: 'o/r', number: 4, state: 'taken' }],
    });
    expect((await post('/api/handovers/done', { id: 'h1', state: 'refused', problem: 'no App' })).status).toBe(200);
    expect(db.select().from(handovers).get()).toMatchObject({ state: 'refused', problem: 'no App' });
    // a refused one is never taken again, and the companion is told so: it does not review it
    const again = await post('/api/handovers/take', { id: 'h1' });
    expect(again.body).toEqual({ ok: true, taken: false });
    expect(db.select().from(handovers).get()?.state).toBe('refused');
  });

  test('a hand-over the run withdrew before the companion took it is not taken; its answer keeps the head reviewed', async () => {
    const ctx = testCtx();
    const { db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({ id: 'h1', runId: 'run1', kind: 'review', repo: 'o/r', number: 4, state: 'withdrawn', createdMs: 1000 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h1' })).body).toEqual({ ok: true, taken: false });
    expect(db.select().from(handovers).get()).toMatchObject({ state: 'withdrawn', taker: null });
    expect((await post('/api/handovers/take', { id: 'gone' })).body).toEqual({ ok: true, taken: false });

    db.insert(handovers)
      .values({ id: 'h2', runId: 'run1', kind: 'review', repo: 'o/r', number: 5, state: 'open', createdMs: 1000 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h2' })).body).toEqual({ ok: true, taken: true });
    const done = {
      id: 'h2',
      state: 'done',
      verdict: 'approve',
      summary: 'fine',
      url: 'u',
      head: 'abc123',
      findings: 2,
    };
    expect((await post('/api/handovers/done', done)).status).toBe(200);
    expect(db.select().from(handovers).where(eq(handovers.id, 'h2')).get()).toMatchObject({
      head: 'abc123',
      findings: 2, // the open findings of an approval, which the run fixes
    });
  });

  test('a hand-over left open or taken by a run that is over is withdrawn when the companion looks', async () => {
    const ctx = testCtx();
    const { app, db } = await bridged(ctx);
    const run = (runId: string, stage: Stage) =>
      db
        .insert(runs)
        .values({ runId, dispatch: dispatch({ runId }), saved: savedAt(stage), facts: {}, updatedMs: 1000 })
        .run();
    run('over', 'stopped');
    run('going', 'reviewing');
    db.insert(handovers)
      .values([
        {
          id: 'h1',
          runId: 'over',
          kind: 'review',
          repo: 'o/r',
          number: 4,
          state: 'taken',
          taker: 'leafy',
          createdMs: 1000,
        },
        { id: 'h2', runId: 'going', kind: 'review', repo: 'o/r', number: 5, state: 'open', createdMs: 1000 },
      ])
      .run();
    const listed = (await app.inject({ method: 'GET', url: '/api/handovers', headers: KEY })).json<{
      items: { id: string; state: string }[];
    }>().items;
    expect(listed.map((h) => [h.id, h.state])).toEqual([
      ['h1', 'withdrawn'],
      ['h2', 'open'],
    ]);
  });

  test('bug 6: a hand-over the run withdrew is listed as withdrawn to the companion that took it, for an hour', async () => {
    const ctx = testCtx();
    const { app, db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({ id: 'h1', runId: 'run1', kind: 'review', repo: 'o/r', number: 4, state: 'open', createdMs: 1000 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h1' })).status).toBe(200);
    const withdraw = (answeredMs: number) =>
      db.update(handovers).set({ state: 'withdrawn', problem: 'the run no longer wants it', answeredMs }).run();
    const listed = async (headers: Record<string, string>) =>
      (await app.inject({ method: 'GET', url: '/api/handovers', headers })).json<{ items: { state: string }[] }>()
        .items;
    withdraw(ctx.now());
    expect((await listed(KEY)).map((h) => h.state)).toEqual(['withdrawn']);
    expect(await listed(SAGE)).toEqual([]); // not another companion's to stop
    withdraw(ctx.now() - 3601 * SECOND_MS);
    expect(await listed(KEY)).toEqual([]); // stopped long ago, or never run
  });

  test('a hand-over one companion took is no other companion to see, take or answer', async () => {
    const ctx = testCtx();
    const { app, db, post } = await bridged(ctx);
    db.insert(handovers)
      .values({ id: 'h1', runId: 'run1', kind: 'review', repo: 'o/r', number: 4, state: 'open', createdMs: 1000 })
      .run();
    expect((await post('/api/handovers/take', { id: 'h1' })).status).toBe(200);
    expect(db.select().from(handovers).get()?.taker).toBe('leafy');
    const listed = async (headers: Record<string, string>) =>
      (await app.inject({ method: 'GET', url: '/api/handovers', headers })).json<{ items: unknown[] }>().items.length;
    expect([await listed(KEY), await listed(SAGE)]).toEqual([1, 0]);
    expect((await post('/api/handovers/take', { id: 'h1' }, SAGE)).status).toBe(409);
    const done = { id: 'h1', state: 'done', verdict: 'approve', summary: 'ship it', url: '' };
    expect((await post('/api/handovers/done', done, SAGE)).status).toBe(403);
    expect(db.select().from(handovers).get()?.state).toBe('taken');
    expect((await post('/api/handovers/done', done)).status).toBe(200);
    // one taken before takers were kept is anyone's, as it was
    db.insert(handovers)
      .values({ id: 'h2', runId: 'run1', kind: 'review', repo: 'o/r', number: 5, state: 'taken', createdMs: 1000 })
      .run();
    expect(await listed(SAGE)).toBe(1);
    expect((await post('/api/handovers/done', { ...done, id: 'h2' }, SAGE)).status).toBe(200);
  });
});
