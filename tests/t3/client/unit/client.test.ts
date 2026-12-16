// The T3 client against a fake T3: its database (tests/support/t3/fake-db.ts), its CLI through a fake exec, its RPC through a
// fake server. Each operation does what T3's own app does, and says why when T3 can't or won't.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stamp } from '#packages/t3/src/db/index.ts';
import { FakeT3Db } from '#tests/support/t3/fake-db.ts';
import { Effect } from 'effect';
import type { Exec, ExecOptions } from '#packages/t3/src/cli.ts';
import { client, type Config, type T3Client } from '#packages/t3/src/client.ts';
import { RESTART_CUT_MS } from '#packages/t3/src/ended.ts';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { fakeT3Mcp, type FakeMcp } from '#tests/support/t3/testing.ts';
import { resetTiers } from '#packages/t3/src/tiers.ts';
import { DEFAULT_SETTINGS } from '@agentlab/core/models';
import { CLAUDE, CODEX, GEMINI, listing, manifestFile, tiersOf } from '#tests/support/t3-models.ts';

const root = mkdtempSync(join(tmpdir(), 't3-client-'));
let n = 0;
let dir: string;
let db: FakeT3Db;
let mcp: FakeMcp;
let t3: T3Client;
let config: Config;
let ran: { argv: string[]; input: string }[];
let answer: (argv: string[], opts: ExecOptions) => Exec;
let stopSettles: boolean;
let refuseStop: string;

const now = () => Date.now();
const ago = (seconds: number) => Date.now() - seconds * SECOND_MS;
const ok = (out: unknown): Exec => ({ code: 0, stdout: JSON.stringify(out), stderr: '' });

function started(at: number): void {
  writeFileSync(join(dir, 'userdata', 'server-runtime.json'), JSON.stringify({ startedAt: stamp(at) }));
}

beforeEach(() => {
  dir = join(root, String((n += 1)));
  mkdirSync(join(dir, 'userdata'), { recursive: true });
  db = new FakeT3Db(join(dir, 'userdata', 'statev2.sqlite'));
  ran = [];
  stopSettles = true;
  refuseStop = '';
  answer = () => ok({});
  mcp = fakeT3Mcp({
    orchestrator_capabilities: () => listing({ ...CLAUDE, instance: 'claude' }),
    'thread.stop': (args) => {
      if (refuseStop) return new Error(refuseStop);
      if (stopSettles) db.interrupt(stamp(now())); // the chat and the chats it started
      expect(args['threadId']).toBe('lead');
      return { sequence: 1 };
    },
    'message.dispatch': (args) => {
      db.say(String(args['threadId']), 'user', String(args['text']), String(args['messageId']), stamp(now()));
      return { sequence: 2 };
    },
  });
  const exec = (argv: string[], opts: ExecOptions = {}): Promise<Exec> => {
    ran.push({ argv, input: opts.input ?? '' });
    if (argv[1] === 'auth' && argv[3] === 'issue') return Promise.resolve(ok({ token: 't0k', sessionId: 's1' }));
    return Promise.resolve(answer(argv, opts));
  };
  config = {
    home: dir,
    userdata: join(dir, 'userdata'),
    db: join(dir, 'userdata', 'statev2.sqlite'),
    workspace: dir,
    mcp: mcp.url,
    exec,
    state: join(dir, 'state'),
    url: 'http://127.0.0.1:1',
    supervisor: join(dir, 'supervisord.conf'),
  };
  t3 = client(config);
});

afterEach(() => {
  resetTiers();
  mcp.stop();
  db.close();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e);
const fails = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(e));

describe('start', () => {
  test('a chat in the project, titled, on the model asked for, in a worktree on its branch', async () => {
    writeFileSync(
      join(dir, 'userdata', 'settings.json'),
      JSON.stringify({
        defaultModelSelection: { instanceId: 'claude', model: 'claude-opus-5-5' },
        providerInstances: { claude: { driver: 'claudeAgent' } },
      }),
    );
    writeFileSync(
      join(dir, 'userdata', 'model-manifest.json'),
      JSON.stringify(manifestFile({ ...CLAUDE, instance: 'claude' })),
    );
    answer = (argv) => (argv[0] === 'git' ? ok({}) : ok({ threadId: 't1' }));
    const thread = await run(
      t3.start({
        project: '/work/app',
        title: 'Fix the bug',
        prompt: 'Do it',
        model: { kind: 'default', effort: 'highest' },
        tree: { branch: 'fix/bug', base: 'origin/main' },
      }),
    );
    expect(thread).toBe('t1');
    const start = ran.find((r) => r.argv[1] === 'thread');
    expect(start?.argv.slice(1)).toEqual([
      'thread',
      'start',
      '--json',
      '--title',
      'Fix the bug',
      '--provider',
      'claude',
      '--model',
      'claude-opus-5-5',
      '--option',
      'effort=max',
      '--worktree',
      'origin/main',
      '--branch',
      'fix/bug',
      '/work/app',
      '-',
    ]);
    expect(start?.input).toBe('Do it');
  });

  test('a tier starts on the model T3 reports for it, resolved once and again only when T3 or the settings change', async () => {
    const settings = join(dir, 'userdata', 'settings.json');
    writeFileSync(
      settings,
      JSON.stringify({
        defaultModelSelection: { instanceId: 'claude', model: 'claude-opus-5-5' },
        providerInstances: { claude: { driver: 'claudeAgent' } },
      }),
    );
    writeFileSync(
      join(dir, 'userdata', 'model-manifest.json'),
      JSON.stringify(manifestFile({ ...CLAUDE, instance: 'claude' })),
    );
    answer = () => ok({ threadId: 't1' });
    const asked = () => mcp.calls.filter((c) => c.tool === 'orchestrator_capabilities').length;
    const start = () =>
      run(t3.start({ project: 'p', title: 't', prompt: 'x', model: { kind: 'tier', tier: 'standard' } }));
    await start();
    await start();
    expect(asked()).toBe(1);
    expect(ran.find((r) => r.argv[1] === 'thread')?.argv).toContain('claude-sonnet-5-5');
    writeFileSync(
      settings,
      JSON.stringify({ defaultModelSelection: { instanceId: 'claude', model: 'claude-sonnet-5-5' } }),
    );
    await start();
    expect(asked()).toBe(2);
  });

  test('every provider T3 lists gets its own quick tier, with Token efficiency mode off too', async () => {
    const many = fakeT3Mcp({ orchestrator_capabilities: () => listing(CLAUDE, CODEX, GEMINI) });
    writeFileSync(
      join(dir, 'userdata', 'settings.json'),
      JSON.stringify({ defaultModelSelection: { instanceId: 'codex' } }),
    );
    writeFileSync(join(dir, 'userdata', 'model-manifest.json'), JSON.stringify(manifestFile(CLAUDE, CODEX, GEMINI)));
    try {
      const off = client({ ...config, mcp: many.url, modelSettings: () => ({ ...DEFAULT_SETTINGS, enabled: false }) });
      const got = await run(off.providers);
      expect(got.map((r) => [r.instance, r.driver, r.tiers.quick.model])).toEqual([
        ['claudeAgent', 'claudeAgent', tiersOf(CLAUDE).tiers.quick.model],
        ['codex', 'codex', tiersOf(CODEX).tiers.quick.model],
        ['antigravity', 'antigravity', tiersOf(GEMINI).tiers.quick.model],
      ]);
      expect(got[0]?.tiers.quick.effort?.levels[0]).toBe('low');
    } finally {
      many.stop();
    }
  });

  test('a keyed start finds the chat a cut-off start made instead of making another', async () => {
    db.startThread('t9', 'p', 'Keyed', stamp(now()));
    db.say('t9', 'user', 'Do it\n\n(docket:k1)', 'm1', stamp(now()));
    expect(
      await run(t3.start({ project: 'p', title: 'Keyed', prompt: 'Do it', key: { key: 'k1', since: ago(60) } })),
    ).toBe('t9');
    expect(ran.filter((r) => r.argv[1] === 'thread')).toEqual([]);
    answer = () => ok({ threadId: 't10' });
    expect(
      await run(t3.start({ project: 'p', title: 'Keyed', prompt: 'Do it', key: { key: 'k2', since: ago(60) } })),
    ).toBe('t10');
    expect(ran.at(-1)?.input).toBe('Do it\n\n(docket:k2)');
  });

  test('a check chat starts in its folder only after the shared "Watch checks" project, made from the parent folder, is added', async () => {
    writeFileSync(
      join(dir, 'userdata', 'settings.json'),
      JSON.stringify({
        defaultModelSelection: { instanceId: 'claude', model: 'claude-opus-5-5' },
        providerInstances: { claude: { driver: 'claudeAgent' } },
      }),
    );
    writeFileSync(
      join(dir, 'userdata', 'model-manifest.json'),
      JSON.stringify(manifestFile({ ...CLAUDE, instance: 'claude' })),
    );
    answer = () => ok({ threadId: 't1' });
    const checks = join(dir, 'state', 'checks');
    const folder = join(checks, 'w1');
    await run(t3.startCheck(checks, folder, 'Checks #1', 'primer'));
    await run(t3.startCheck(checks, join(checks, 'w2'), 'Checks #2', 'primer'));
    const verbs = ran.filter((r) => r.argv[1] === 'project' || r.argv[1] === 'thread');
    expect(verbs.map((r) => r.argv.slice(1, 3).join(' '))).toEqual([
      'project add',
      'thread start',
      'project add',
      'thread start',
    ]);
    expect(verbs[0]?.argv.slice(1)).toEqual(['project', 'add', '--title', 'Watch checks', checks]);
    expect(verbs[1]?.argv.at(-2)).toBe(folder);
    expect(existsSync(checks)).toBe(true);
  });

  test("T3's refusal is T3Refused with its reason; a T3 that is down or times out is T3Unreachable", async () => {
    answer = () => ({ code: 1, stdout: JSON.stringify({ error: 'unknown project' }), stderr: '' });
    expect(await fails(t3.start({ project: 'p', title: 't', prompt: 'x' }))).toMatchObject({
      _tag: 'T3Refused',
      why: 'start a chat: unknown project',
    });
    answer = () => ({ code: 1, stdout: '', stderr: 'T3 server is not running' });
    expect((await fails(t3.start({ project: 'p', title: 't', prompt: 'x' })))._tag).toBe('T3Unreachable');
    answer = () => ({ code: 124, stdout: '', stderr: '' });
    expect(await fails(t3.start({ project: 'p', title: 't', prompt: 'x' }))).toMatchObject({
      _tag: 'T3Unreachable',
      why: 'start a chat: t3 timed out',
    });
  });
});

describe('message and nudge', () => {
  test('a message goes by `t3 thread send` and says how T3 delivers it', async () => {
    answer = () => ok({ delivery: 'queued' });
    expect(await run(t3.message('t1', 'hello'))).toEqual({ delivery: 'queued' });
    expect(ran.at(-1)).toEqual({ argv: ['t3', 'thread', 'send', '--json', 't1', '-'], input: 'hello' });
  });

  test('a keyed message goes once over the RPC under ids from its key, and lands', async () => {
    db.startThread('t1', 'p', 'Chat', stamp(now()));
    await run(t3.message('t1', 'remember', 'k1'));
    const sent = mcp.calls.find((c) => c.tool === 'message.dispatch');
    expect(sent?.arguments).toMatchObject({
      commandId: 'agentlab:k1',
      messageId: 'message:agentlab:k1',
      threadId: 't1',
    });
    expect(await run(t3.landed(['k1', 'k2']))).toEqual(new Set(['k1']));
  });

  test('a nudge carries an idle chat on with its words', async () => {
    await run(t3.nudge('t1', 'Continue'));
    expect(ran.at(-1)).toEqual({ argv: ['t3', 'thread', 'send', '--json', 't1', '-'], input: 'Continue' });
    answer = () => ({ code: 1, stdout: '', stderr: 'no such thread' });
    expect(await fails(t3.nudge('t1', 'Continue'))).toMatchObject({ _tag: 'T3Refused', why: 'nudge: no such thread' });
  });
});

describe('stop', () => {
  beforeEach(() => {
    db.startThread('lead', 'p', 'Lead', stamp(ago(60)));
    db.startThread('kid', 'p', 'Worker', stamp(ago(60)), 'lead');
    db.addRun('r1', 'lead', 'running', stamp(ago(30)), null);
    db.addRun('r2', 'kid', 'running', stamp(ago(30)), null);
  });

  test('goes as T3 Stop on a token revoked after, and is done once T3 shows the chat and its workers settled', async () => {
    await run(t3.stop('lead', 0));
    expect(mcp.calls.at(-1)).toMatchObject({ tool: 'thread.stop', arguments: { threadId: 'lead' } });
    expect(ran.at(-1)?.argv.slice(1)).toEqual(['auth', 'session', 'revoke', 's1']);
  });

  test('T3 taking it is not enough: a chat still running is NotSettled, naming what still runs', async () => {
    stopSettles = false;
    const e = await fails(t3.stop('lead', 0));
    expect(e._tag).toBe('NotSettled');
    expect(e.why).toContain('lead (running), kid (running)');
  });

  test("T3's refusal is T3Refused with its reason, never a quiet stop", async () => {
    refuseStop = 'thread is archived';
    expect(await fails(t3.stop('lead', 0))).toMatchObject({
      _tag: 'T3Refused',
      why: 'stop a chat: thread is archived',
    });
  });

  test('a T3 that is down is T3Unreachable', async () => {
    mcp.stop();
    expect((await fails(t3.stop('lead', 0)))._tag).toBe('T3Unreachable');
  });
});

describe('turn', () => {
  test('an interrupt live across T3’s restart is the restart’s cut', async () => {
    db.startThread('t1', 'p', 'Chat', stamp(ago(600)));
    db.addRun('r1', 't1', 'interrupted', stamp(ago(600)), stamp(ago(300)));
    started(ago(290));
    expect(await run(t3.turn('t1'))).toMatchObject({ state: 'restart_cut', run: 'r1' });
  });

  test('an interrupt with no restart near it is its owner’s stop', async () => {
    db.startThread('t1', 'p', 'Chat', stamp(ago(3600)));
    db.addRun('r1', 't1', 'interrupted', stamp(ago(600)), stamp(ago(300)));
    started(ago(3600));
    expect(await run(t3.turn('t1'))).toMatchObject({ state: 'owner_stopped' });
    expect(await run(t3.restarted)).toBeCloseTo(ago(3600), -3);
  });

  test('a stop just after T3’s start reads owner_stopped, and endedBy holds it as unsure for RESTART_CUT_MS', async () => {
    const { endedBy } = await import('#packages/t3/src/ended.ts');
    db.startThread('t1', 'p', 'Chat', stamp(ago(60)));
    db.addRun('r1', 't1', 'interrupted', stamp(ago(20)), stamp(ago(10)));
    started(ago(30));
    const turn = await run(t3.turn('t1'));
    const restart = await run(t3.restarted);
    expect(turn.state).toBe('owner_stopped');
    expect(endedBy(turn, restart, now())).toBe('unsure');
    expect(endedBy(turn, restart, now() + RESTART_CUT_MS)).toBe('owner');
  });

  test('a database T3 has not made yet is T3Unreachable', async () => {
    const lost = client({
      home: dir,
      userdata: join(dir, 'userdata'),
      db: join(dir, 'none', 'statev2.sqlite'),
      workspace: dir,
      mcp: mcp.url,
      exec: () => Promise.resolve(ok({})),
      state: dir,
      url: 'http://127.0.0.1:1',
      supervisor: join(dir, 'supervisord.conf'),
    });
    expect((await fails(lost.turn('t1')))._tag).toBe('T3Unreachable');
  });
});

describe('children and activity', () => {
  test('the chats a chat started, and its or their newest activity', async () => {
    db.startThread('lead', 'p', 'Lead', stamp(ago(600)));
    db.startThread('kid', 'p', 'Worker', stamp(ago(500)), 'lead');
    db.say('kid', 'assistant', 'working', 'm1', stamp(ago(100)));
    expect(await run(t3.children('lead'))).toEqual(['kid']);
    expect(await run(t3.activity('lead'))).toBeCloseTo(ago(100), -3);
    expect(await run(t3.runs('lead'))).toMatchObject({ going: [], last: '' });
  });

  test('a mark in the brief of a chat, or of the chat that started it at any depth, and nowhere else', async () => {
    db.startThread('lead', 'p', 'Lead', stamp(ago(600)));
    db.startThread('kid', 'p', 'Worker', stamp(ago(500)), 'lead');
    db.startThread('grandkid', 'p', 'Worker', stamp(ago(400)), 'kid');
    db.startThread('other', 'p', 'Other', stamp(ago(300)));
    db.startThread('late', 'p', 'Late', stamp(ago(300)));
    db.say('lead', 'user', 'Review it\n\n(mark:x)', 'm1', stamp(ago(590)));
    db.say('kid', 'user', 'Disprove this', 'm2', stamp(ago(490)));
    db.say('grandkid', 'user', 'Look here', 'm3', stamp(ago(390)));
    db.say('other', 'user', 'Fix the build', 'm4', stamp(ago(290)));
    for (let i = 0; i < 6; i++) db.say('late', 'user', i === 5 ? '(mark:x)' : 'hello', `l${i}`, stamp(ago(280 - i)));
    expect(await run(t3.marked('lead', '(mark:x)'))).toBe(true);
    expect(await run(t3.marked('kid', '(mark:x)'))).toBe(true);
    expect(await run(t3.marked('grandkid', '(mark:x)'))).toBe(true);
    expect(await run(t3.marked('other', '(mark:x)'))).toBe(false);
    expect(await run(t3.marked('late', '(mark:x)'))).toBe(false); // said far into a chat is not its brief
    expect(await run(t3.marked('unknown', '(mark:x)'))).toBe(false);
  });
});

describe('release', () => {
  test('drops the worktrees the chat and its workers have that are still on disk, keeping nothing', async () => {
    const tree = join(dir, 'tree');
    mkdirSync(tree);
    db.startThread('t1', 'p', 'Lead', stamp(ago(600)));
    db.startThread('kid', 'p', 'Worker', stamp(ago(500)), 't1');
    db.patchThread('t1', { worktreePath: tree });
    db.patchThread('kid', { worktreePath: join(dir, 'gone') });
    answer = () => ({ code: 0, stdout: 'removed 1\n', stderr: '' });
    expect(await run(t3.release('t1'))).toBe('removed 1');
    expect(ran.map((r) => r.argv[0])).toEqual(['agent-worktree-remove']);
    expect(ran.at(-1)?.input).toBe(`${tree}\n`);
  });

  test('a failed removal fails the try as WorktreeNotRemoved, naming the worktree and the command error', async () => {
    const tree = join(dir, 'tree');
    mkdirSync(tree);
    db.startThread('t1', 'p', 'Lead', stamp(ago(600)));
    db.patchThread('t1', { worktreePath: tree });
    answer = () => ({ code: 1, stdout: '', stderr: 'fatal: cannot lock\n' });
    const e = await fails(t3.release('t1'));
    expect(e._tag).toBe('WorktreeNotRemoved');
    expect(e.why).toContain(tree);
    expect(e.why).toContain('fatal: cannot lock');
  });

  test('a worktree that is already gone is a success, not a removal to fail', async () => {
    db.startThread('t1', 'p', 'Lead', stamp(ago(600)));
    db.patchThread('t1', { worktreePath: join(dir, 'gone') });
    answer = () => ({ code: 1, stdout: '', stderr: 'would fail' });
    expect(await run(t3.release('t1'))).toBe('no worktrees left');
    expect(ran).toEqual([]);
  });

  test('a chat with no worktree left on disk has nothing to drop', async () => {
    db.startThread('t1', 'p', 'Lead', stamp(ago(600)));
    expect(await run(t3.release('t1'))).toBe('no worktrees left');
    expect(ran).toEqual([]);
  });

  test('a chat T3 no longer knows has nothing to drop, and T3 being down is no reason to ask it', async () => {
    expect(await run(t3.release('deleted-chat'))).toBe('no worktrees left');
    expect(ran).toEqual([]); // the worktrees are read from its database, never asked of the server
  });

  test('a database that cannot be read fails the try as unreachable, so the job tries again', async () => {
    const unreadable = join(dir, 'unreadable.sqlite');
    mkdirSync(unreadable); // there, but not a database file
    const broken = client({
      home: dir,
      userdata: join(dir, 'userdata'),
      db: unreadable,
      workspace: dir,
      mcp: mcp.url,
      exec: () => Promise.resolve(ok({})),
      state: dir,
      url: 'http://127.0.0.1:1',
      supervisor: join(dir, 'supervisord.conf'),
    });
    expect((await fails(broken.release('t1')))._tag).toBe('T3Unreachable');
  });
});
