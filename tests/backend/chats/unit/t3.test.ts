import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runtime, type WatchAsk } from '@agentlab/core/runtime';
import type { Tree } from '@agentlab/t3';
import { Effect } from 'effect';
import { fakeT3Mcp, t3Sessions, testCtx, type TestCtx } from '#tests/support/accounts/agent.ts';
import {
  writeMessages,
  writeModes,
  writeProjects,
  writeRuns,
  writeThreads,
  writeTurns,
} from '#tests/support/accounts/t3-fixture.ts';
import { resetTiers } from '#packages/t3/src/tiers.ts';
import { CLAUDE, listing, manifestFile } from '#tests/support/t3-models.ts';

const t3 = <A, E>(work: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(work);

// The agent's T3 as the Accounts app reaches it, through @agentlab/t3's client on its paths and shell.
const appIds = (ctx: TestCtx) => t3(ctx.t3.client().live);
const watched = (ctx: TestCtx, ask: WatchAsk) => t3(ctx.t3.client().watched(ask));
const chatRuns = (ctx: TestCtx, thread: string) => t3(ctx.t3.client().runs(thread));
const chatActivity = (ctx: TestCtx, thread: string) => t3(ctx.t3.client().activity(thread));
const interrupt = (ctx: TestCtx, thread: string) => t3(ctx.t3.client().interrupt(thread));
const pendingRequests = (ctx: TestCtx, thread: string) => t3(ctx.t3.client().pending(thread));
const submitted = (ctx: TestCtx, run: string) => t3(ctx.t3.client().submitted(run));
const compacted = (ctx: TestCtx, thread: string) => t3(ctx.t3.client().compacted(thread));
const runtimeModeOf = (ctx: TestCtx, thread: string) => t3(ctx.t3.client().mode(thread));
const holdApproval = (ctx: TestCtx, thread: string) => t3(ctx.t3.client().setMode(thread, 'approval-required'));
const respond = (ctx: TestCtx, thread: string, id: string, decision: 'accept' | 'decline') =>
  t3(ctx.t3.client().respond(thread, id, decision));
const settle = (ctx: TestCtx, thread: string) => t3(ctx.t3.client().settle(thread));
const startChat = (ctx: TestCtx, project: string, title: string, prompt: string, tree?: Tree) =>
  t3(ctx.t3.client().start({ project, title, prompt, ...(tree ? { tree } : {}) })).then((thread) => ({ thread }));
const sendChat = (ctx: TestCtx, thread: string, message: string) =>
  t3(
    ctx.t3
      .client()
      .message(thread, message)
      .pipe(
        Effect.as({ ok: true as const }),
        Effect.catch((e) => Effect.succeed({ ok: false as const, why: e.why })),
      ),
  );

describe("the T3 app's ids", () => {
  test("none before T3 has run, then its environment and the owner's newest chat", async () => {
    const ctx = testCtx();
    expect(await appIds(ctx)).toMatchObject({ environment: '', newest: '' });
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    writeFileSync(join(ctx.paths.t3Home, 'userdata', 'environment-id'), 'env-1\n');
    writeThreads(ctx.paths.t3Db, [
      { id: 'mine', updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'user' },
      { id: 'worker', updated: '2026-12-02T10:00:00.000Z', deleted: null, createdBy: 'mcp' },
      { id: 'gone', updated: '2026-12-03T10:00:00.000Z', deleted: '2026-12-03', createdBy: 'user' },
    ]);
    writeProjects(ctx.paths.t3Db, []);
    writeRuns(ctx.paths.t3Db, []);
    writeTurns(ctx.paths.t3Db, [], []);
    writeMessages(ctx.paths.t3Db, []);
    expect(await appIds(ctx)).toMatchObject({ environment: 'env-1', newest: 'mine' });
  });
});

describe("the hub's ping polls of the host agent", () => {
  test("none before T3 has run; then where T3 is now, then the runs since, in the contract's shape", async () => {
    const ctx = testCtx();
    expect(watched(ctx, { mark: null, jobs: [] })).rejects.toThrow();
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    writeThreads(ctx.paths.t3Db, [
      { id: 'mine', updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'user' },
    ]);
    writeProjects(ctx.paths.t3Db, []);
    writeTurns(ctx.paths.t3Db, [], []);
    writeMessages(ctx.paths.t3Db, []);
    const at = '2026-12-01T11:00:00.000Z';
    writeRuns(ctx.paths.t3Db, [
      { id: 'r1', thread: 'mine', status: 'completed', requested: '2026-12-01T10:00:00.000Z', completed: at },
    ]);
    const start = await watched(ctx, { mark: null, jobs: [] });
    expect(start.start).toEqual({ runs: at, requests: '' });
    writeRuns(ctx.paths.t3Db, [
      { id: 'r2', thread: 'mine', status: 'failed', requested: at, completed: '2026-12-01T12:00:00.000Z' },
    ]);
    const next = await watched(ctx, { mark: start.start, jobs: [] });
    expect(runtime.watch.output.parse(next)).toEqual(next);
    expect(next.runs.map((r) => [r.rid, r.status, r.worker])).toEqual([['r2', 'failed', false]]);
  });
});

describe("a chat's runs as T3's database shows them", () => {
  test("its runs and its workers' still going, with their status, and its own newest run's status", async () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    writeThreads(ctx.paths.t3Db, [
      { id: 'lead', updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'user' },
      { id: 'other', updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'user' },
    ]);
    const at = '2026-12-01T11:00:00.000Z';
    const runs = (status: string) => [
      { id: 'r1', thread: 'lead', status: 'completed', requested: '2026-12-01T10:00:00.000Z', completed: at },
      { id: 'r2', thread: 'lead', status, requested: at, completed: null },
      { id: 'r3', thread: 'kid', status, requested: at, completed: null },
      { id: 'r4', thread: 'other', status: 'running', requested: at, completed: null },
    ];
    writeRuns(ctx.paths.t3Db, runs('running'), [['kid', 'lead']]);
    expect(await chatRuns(ctx, 'lead')).toEqual({
      going: [
        { thread: 'lead', status: 'running' },
        { thread: 'kid', status: 'running' },
      ],
      last: 'running',
      ended: 0,
      restarted: 0,
    });
    writeRuns(ctx.paths.t3Db, runs('interrupted'));
    expect(await chatRuns(ctx, 'lead')).toEqual({ going: [], last: 'interrupted', ended: 0, restarted: 0 });
    expect(await chatRuns(ctx, 'none')).toEqual({ going: [], last: '', ended: 0, restarted: 0 });
    writeFileSync(
      join(ctx.paths.t3Home, 'userdata', 'server-runtime.json'),
      '{"startedAt":"2026-12-01T11:00:07.000Z"}',
    );
    expect((await chatRuns(ctx, 'none')).restarted).toBe(Date.parse(at) + 7000);
  });

  test('the run that ended last is its last, not the one asked last: a queued message cancelled early changes nothing', async () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    writeThreads(ctx.paths.t3Db, [
      { id: 'lead', updated: '2026-12-03T17:57:26.000Z', deleted: null, createdBy: 'user' },
    ]);
    const ms = (iso: string) => Date.parse(iso);
    const r14 = {
      id: 'r14',
      thread: 'lead',
      status: 'cancelled',
      requested: '2026-12-03T17:41:19.000Z',
      completed: '2026-12-03T17:55:06.000Z',
    };
    const r15 = {
      id: 'r15',
      thread: 'lead',
      status: 'cancelled',
      requested: '2026-12-03T17:42:11.000Z',
      completed: '2026-12-03T17:42:13.000Z',
    };
    const r16 = {
      id: 'r16',
      thread: 'lead',
      status: 'completed',
      requested: '2026-12-03T17:55:35.000Z',
      completed: '2026-12-03T17:57:26.000Z',
    };
    writeRuns(ctx.paths.t3Db, [r14, r15]);
    expect(await chatRuns(ctx, 'lead')).toMatchObject({ last: 'cancelled', ended: ms(r14.completed) });
    writeRuns(ctx.paths.t3Db, [r14, r15, r16]);
    expect(await chatRuns(ctx, 'lead')).toMatchObject({ last: 'completed', ended: ms(r16.completed) });
  });

  test("its last activity: its own or a worker's change, run or message, whichever is newest", async () => {
    const ctx = testCtx();
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    const s = (iso: string) => Date.parse(iso);
    writeThreads(ctx.paths.t3Db, [
      { id: 'lead', updated: '2026-12-01T10:00:00.000Z', deleted: null, createdBy: 'user' },
    ]);
    writeRuns(ctx.paths.t3Db, []);
    writeMessages(ctx.paths.t3Db, []);
    expect(await chatActivity(ctx, 'none')).toBe(0);
    expect(await chatActivity(ctx, 'lead')).toBe(s('2026-12-01T10:00:00.000Z'));
    const run = { id: 'r1', thread: 'kid', status: 'running', requested: '2026-12-01T11:00:00.000Z', completed: null };
    writeRuns(ctx.paths.t3Db, [run], [['kid', 'lead']]);
    expect(await chatActivity(ctx, 'lead')).toBe(s('2026-12-01T11:00:00.000Z'));
    writeMessages(ctx.paths.t3Db, [
      ['kid', '2026-12-01T11:30:00.000Z'],
      ['other', '2026-12-01T13:00:00.000Z'],
    ]);
    expect(await chatActivity(ctx, 'lead')).toBe(s('2026-12-01T11:30:00.000Z'));
    writeRuns(ctx.paths.t3Db, [{ ...run, status: 'completed', completed: '2026-12-01T12:00:00.000Z' }]);
    expect(await chatActivity(ctx, 'lead')).toBe(s('2026-12-01T12:00:00.000Z'));
  });
});

describe("changes to a chat over T3's WebSocket RPC", () => {
  test('a stop goes as T3 Stop with a fresh command id, on a token revoked after', async () => {
    const t3 = fakeT3Mcp({});
    try {
      const ctx = testCtx();
      ctx.env.t3Mcp = t3.url;
      t3Sessions(ctx.sh);
      await interrupt(ctx, 'mcp:t1');
      await interrupt(ctx, 'mcp:t1');
      expect(t3.calls).toMatchObject([
        { tool: 'thread.stop', arguments: { type: 'thread.stop', threadId: 'mcp:t1' } },
        { tool: 'thread.stop', arguments: { type: 'thread.stop', threadId: 'mcp:t1' } },
      ]);
      const ids = t3.calls.map((c) => String(c.arguments['commandId']));
      expect(ids.every((id) => id.startsWith('agentlab:'))).toBe(true);
      expect(new Set(ids).size).toBe(2);
      expect(ctx.sh.execs.filter((e) => e.argv[1] === 'auth' && e.argv[3] === 'revoke')).toHaveLength(2);
    } finally {
      t3.stop();
    }
  });

  test("T3's refusal, a refused token and a T3 that is down are errors, never a quiet stop", async () => {
    const t3 = fakeT3Mcp({ 'thread.stop': () => new Error('Run r1 is not interruptible.') });
    const ctx = testCtx();
    ctx.env.t3Mcp = t3.url;
    try {
      t3Sessions(ctx.sh);
      expect(await failure(interrupt(ctx, 'mcp:t1'))).toBe('stop a chat: Run r1 is not interruptible.');
      ctx.sh.answer = (argv) =>
        argv[1] === 'auth' && argv[3] === 'issue'
          ? { code: 0, stdout: JSON.stringify({ token: 'wrong', sessionId: 's1' }), stderr: '' }
          : undefined;
      expect(await failure(interrupt(ctx, 'mcp:t1'))).toStartWith('stop a chat: T3 closed the connection');
    } finally {
      t3.stop();
    }
    // its port, closed now (a fixed port like 9 may hang instead of refusing, as on WSL)
    t3Sessions(ctx.sh);
    expect(await failure(interrupt(ctx, 'mcp:t1'))).toStartWith('stop a chat: T3 closed the connection');
  });
});

describe("a watch's check chats as T3 shows them", () => {
  const ctxs: string[] = [];
  afterEach(resetTiers);

  afterAll(() => {
    for (const home of ctxs) rmSync(home, { recursive: true, force: true });
  });
  const chats = () => {
    const ctx = testCtx();
    ctxs.push(ctx.env.home);
    mkdirSync(dirname(ctx.paths.t3Db), { recursive: true });
    writeThreads(ctx.paths.t3Db, [
      { id: 'check', updated: '2026-12-07T10:00:00.000Z', deleted: null, createdBy: 'user' },
      { id: 'other', updated: '2026-12-07T10:00:00.000Z', deleted: null, createdBy: 'user' },
    ]);
    return ctx;
  };

  test('the approvals it waits on, each with the tool it is for; answered ones and other chats’ are not', async () => {
    const ctx = chats();
    const claude = (call: string) => `approval:check:native-request:${call}:1`;
    writeTurns(
      ctx.paths.t3Db,
      [
        { id: claude('toolu_1'), thread: 'check', kind: 'command', status: 'pending' },
        { id: 'codex:elicit:7', thread: 'check', kind: 'mcp-elicitation', status: 'pending' },
        { id: claude('toolu_2'), thread: 'check', kind: 'command', status: 'resolved' },
        { id: claude('toolu_3'), thread: 'other', kind: 'command', status: 'pending' },
      ],
      [
        {
          id: 'run-1:native-item:toolu_1',
          thread: 'check',
          run: 'run-1',
          type: 'dynamic_tool',
          status: 'inProgress',
          payload: { toolName: 'mcp__logs__resolve_issue' },
        },
        {
          id: 'run-1:native-item:toolu_2',
          thread: 'check',
          run: 'run-1',
          type: 'dynamic_tool',
          status: 'completed',
          payload: { toolName: 'Bash' },
        },
      ],
    );
    expect(await pendingRequests(ctx, 'check')).toEqual([
      { requestId: claude('toolu_1'), kind: 'command', tool: 'mcp__logs__resolve_issue' },
      { requestId: 'codex:elicit:7', kind: 'mcp-elicitation', tool: '' }, // no tool shown: the gate refuses it
    ]);
  });

  test('a check’s answer is what its run handed T3’s submit tool; none when it handed nothing or not JSON', async () => {
    const ctx = chats();
    const submit = (id: string, run: string, json: string) => ({
      id,
      thread: 'check',
      run,
      type: 'dynamic_tool',
      status: 'completed',
      payload: { toolName: 'mcp__t3-code__t3_submit_output', input: { json } },
    });
    writeTurns(
      ctx.paths.t3Db,
      [],
      [
        submit('a', 'run-1', '{"claims":[]}'),
        submit('b', 'run-2', 'not json'),
        {
          id: 'c',
          thread: 'check',
          run: 'run-3',
          type: 'dynamic_tool',
          status: 'completed',
          payload: { toolName: 'mcp__logs__query_logs', input: { json: '{}' } },
        },
        { id: 'd', thread: 'other', run: 'run-4', type: 'compaction', status: 'completed', payload: {} },
      ],
    );
    expect(await Promise.all([submitted(ctx, 'run-1'), submitted(ctx, 'run-2'), submitted(ctx, 'run-3')])).toEqual([
      { claims: [] },
      undefined,
      undefined,
    ]);
    expect(await Promise.all([compacted(ctx, 'check'), compacted(ctx, 'other')])).toEqual([false, true]);
  });

  test('its runtime mode as T3 keeps it', async () => {
    const ctx = chats();
    writeModes(ctx.paths.t3Db, [
      ['check', 'approval-required'],
      ['other', 'full-access'],
    ]);
    const modes = [runtimeModeOf(ctx, 'check'), runtimeModeOf(ctx, 'other'), runtimeModeOf(ctx, 'gone')];
    expect(await Promise.all(modes)).toEqual(['approval-required', 'full-access', '']);
  });

  test('the tiers of the default provider: from T3’s manifest order, its live listing and the owner’s settings', async () => {
    const t3Mcp = fakeT3Mcp({ orchestrator_capabilities: () => listing(CLAUDE) });
    try {
      const ctx = chats();
      ctx.env.t3Mcp = t3Mcp.url;
      t3Sessions(ctx.sh);
      mkdirSync(dirname(ctx.paths.t3Settings), { recursive: true });
      writeFileSync(
        ctx.paths.t3Settings,
        JSON.stringify({
          defaultModelSelection: { instanceId: 'claudeAgent', model: 'claude-opus-5-5' },
          textGenerationModelSelection: { instanceId: 'claudeAgent', model: 'claude-haiku-5-5' },
        }),
      );
      writeFileSync(join(ctx.paths.t3Home, 'userdata', 'model-manifest.json'), JSON.stringify(manifestFile(CLAUDE)));
      const models = async () => Object.values((await t3(ctx.t3.client().tiers))?.tiers ?? {}).map((c) => c.model);
      expect(await models()).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
      // the owner pins the quick tier: the tiers follow their settings file with no restart
      mkdirSync(dirname(ctx.paths.modelSettings), { recursive: true });
      writeFileSync(
        ctx.paths.modelSettings,
        JSON.stringify({ pins: { claudeAgent: { quick: { model: 'claude-sonnet-5-5', effort: 'low' } } } }),
      );
      expect((await t3(ctx.t3.client().tiers))?.tiers.quick).toMatchObject({
        model: 'claude-sonnet-5-5',
        level: 'low',
      });
      mkdirSync(dirname(ctx.paths.settings), { recursive: true });
      writeFileSync(ctx.paths.settings, JSON.stringify({ token_efficiency: false }));
      expect(await models()).toEqual(['claude-opus-5-5', 'claude-opus-5-5', 'claude-opus-5-5']); // Token efficiency mode off
    } finally {
      t3Mcp.stop();
    }
  });

  test('held to approval-required mode, answered, and settled over T3’s RPC', async () => {
    const t3 = fakeT3Mcp({});
    try {
      const ctx = testCtx();
      ctxs.push(ctx.env.home);
      ctx.env.t3Mcp = t3.url;
      t3Sessions(ctx.sh);
      await holdApproval(ctx, 'check');
      await respond(ctx, 'check', 'req-1', 'decline');
      await settle(ctx, 'check');
      expect(t3.calls.map((c) => c.arguments)).toMatchObject([
        { type: 'thread.runtime-mode.set', threadId: 'check', runtimeMode: 'approval-required' },
        { type: 'runtime-request.respond', threadId: 'check', requestId: 'req-1', decision: 'decline' },
        { type: 'thread.settle', threadId: 'check' },
      ]);
    } finally {
      t3.stop();
    }
  });
});

describe('a new chat in a worktree', () => {
  const starting = (head: { code: number; stdout: string }) => {
    const ctx = testCtx();
    ctx.sh.answer = (argv) =>
      argv.includes('symbolic-ref') ? { ...head, stderr: '' } : { code: 0, stdout: '{"threadId":"t1"}', stderr: '' };
    return ctx;
  };
  const startArgs = (ctx: ReturnType<typeof testCtx>) => ctx.sh.execs.find((e) => e.argv.includes('start'))?.argv ?? [];

  test("starts from the project's default branch when none is named", async () => {
    const ctx = starting({ code: 0, stdout: 'origin/main\n' });
    expect(await startChat(ctx, '/w/app', 'AGE-1', 'go', { branch: 'docket/age-1' })).toEqual({ thread: 't1' });
    const args = startArgs(ctx);
    expect(args.slice(args.indexOf('--worktree'), args.indexOf('--worktree') + 4)).toEqual([
      '--worktree',
      'origin/main',
      '--branch',
      'docket/age-1',
    ]);
  });

  test('starts from the base it is given, or HEAD when the folder names no default', async () => {
    const based = starting({ code: 1, stdout: '' });
    await startChat(based, '/w/app', 'r', 'go', { branch: 'b-review', base: 'docket/age-1' });
    expect(startArgs(based)).toContain('docket/age-1');
    const bare = starting({ code: 1, stdout: '' });
    await startChat(bare, '/w/app', 'r', 'go', { branch: 'b' });
    expect(startArgs(bare)).toContain('HEAD');
  });

  test('a chat with no worktree asked for starts in the project folder', async () => {
    const ctx = starting({ code: 0, stdout: 'origin/main\n' });
    await startChat(ctx, '/w/app', 'AGE-1', 'go');
    expect(startArgs(ctx)).not.toContain('--worktree');
  });
});

describe('a message into a chat', () => {
  const homes: string[] = [];
  afterAll(() => {
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  });
  const sending = (reply: { code: number; stdout: string; stderr: string }) => {
    const ctx = testCtx();
    homes.push(ctx.env.home);
    ctx.sh.answer = () => reply;
    return ctx;
  };

  test('is taken, or says why T3 did not take it: its own error, its stderr, or a timeout', async () => {
    expect(await sendChat(sending({ code: 0, stdout: '{"runId":"r1"}', stderr: '' }), 't1', 'go')).toEqual({
      ok: true,
    });
    const error = JSON.stringify({ error: 'the chat is still settling' });
    expect(await sendChat(sending({ code: 1, stdout: error, stderr: '' }), 't1', 'go')).toEqual({
      ok: false,
      why: 'send a message: the chat is still settling',
    });
    expect(await sendChat(sending({ code: 1, stdout: 'not json', stderr: '' }), 't1', 'go')).toEqual({
      ok: false,
      why: 'send a message: not json',
    });
    expect(await sendChat(sending({ code: 1, stdout: '', stderr: 'No running T3 Code server' }), 't1', 'go')).toEqual({
      ok: false,
      why: 'send a message: No running T3 Code server',
    });
    expect(await sendChat(sending({ code: 124, stdout: '', stderr: '' }), 't1', 'go')).toEqual({
      ok: false,
      why: 'send a message: t3 timed out',
    });
    expect(await sendChat(sending({ code: 1, stdout: '', stderr: '' }), 't1', 'go')).toEqual({
      ok: false,
      why: 'send a message: T3 did not take it',
    });
  });
});

// What the promise failed with ('' when it did not fail).
async function failure(p: Promise<unknown>): Promise<string> {
  return p.then(
    () => '',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
}
