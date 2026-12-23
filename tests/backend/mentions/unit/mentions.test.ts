// A companion's @mention run in the agent: its chat, in the companion's role, and its reply back over the link.
import type { Tier } from '@agentlab/core/models';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as companions from '#backend/src/features/companions/utils/records.ts';
import { eq } from 'drizzle-orm';
import { mentions as rows } from '#backend/src/features/mentions/schema.ts';
import { HALT_TRIES } from '@agentlab/core/docket-model';
import { freshMention, mentionState } from '#backend/src/features/mentions/machine.ts';
import { ReleasedError } from '@agentlab/platform/queue';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import type { Chats, Turn } from '#backend/src/features/chats/index.ts';
import { ChatsService } from '#backend/src/features/chats/index.ts';
import type { ChatsShape } from '#tests/support/accounts/layers.ts';
import { MentionsRepository } from '#backend/src/features/mentions/repository.ts';
import { MentionsService } from '#backend/src/features/mentions/service.ts';
import { MentionHost } from '#backend/src/features/mentions/utils/host.ts';
import { fromOwner, handoff, MAX_CHATS } from '#backend/src/features/mentions/utils/run.ts';
import type { Mention, MentionHostApi } from '#backend/src/features/mentions/utils/types.ts';
import { Stopping } from '#backend/src/core/stopping.ts';
import { Database, MIGRATIONS, type Db } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';
import { Effect, Layer } from 'effect';
import { stopAll, testCtx, until, within, type TestCtx } from '#tests/support/accounts/agent.ts';

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

type Message = Record<string, unknown>;

class World implements Chats {
  started: { thread: string; project: string; title: string; message: string; tier: Tier | undefined }[] = [];
  sent: [string, string][] = [];
  stopped: string[] = [];
  settled: string[] = [];
  live = new Set<string>();
  reports: { id: string; state: string; extra: { thread?: string; reason?: string } }[] = [];
  mcp: { thread: string; companion: string | undefined; message: Message }[] = [];
  refuseReply = '';
  stopRefused = ''; // T3 refuses a stop, saying this
  stopIgnored = false; // T3 takes a stop, but the chat's run goes on
  stopJobs: string[] = []; // the jobs that drive a cancelled run's stop
  paused: number | undefined;
  readonly ctx: TestCtx;
  readonly owners: ChatsShape;
  readonly db: Db;
  readonly service: MentionsService['Service'];
  readonly stopping = new AbortController();
  reads = 0; // reads of a run's row
  jobs: Promise<void>[] = []; // every mention run started, ended before the database closes

  constructor() {
    this.ctx = testCtx();
    const { db, close } = openMigrated(join(this.ctx.paths.state, 'runs.db'), MIGRATIONS.accounts);
    closers.push(() => stopAll(this.stopping, this.jobs, close));
    this.owners = Effect.runSync(
      ChatsService.pipe(Effect.provide(ChatsService.layer), Effect.provide(Database.layer(db))),
    );
    this.db = db;
    const repo = Effect.runSync(
      MentionsRepository.pipe(Effect.provide(MentionsRepository.layer), Effect.provide(Database.layer(db))),
    );
    const host: MentionHostApi = {
      ctx: this.ctx,
      chats: this,
      owners: this.owners,
      companions,
      pausedUntil: () => Promise.resolve(this.paused),
      report: (id, state, extra) => {
        this.reports.push({ id, state, extra });
        return Promise.resolve();
      },
      mcp: (thread, companion, message) => {
        this.mcp.push({ thread, companion, message });
        if (message['method'] === 'tools/call' && this.refuseReply) {
          return Promise.resolve({ jsonrpc: '2.0', id: message['id'], error: { code: -1, message: this.refuseReply } });
        }
        return Promise.resolve(message['id'] === undefined ? null : { jsonrpc: '2.0', id: message['id'], result: {} });
      },
      stopping: (m) => {
        this.stopJobs.push(m.mentionId);
        return Promise.resolve();
      },
      pollMs: 2,
      checkMs: [1, 1, 1, 1],
      retryMs: 1,
      stopped: this.stopping.signal,
    };
    const counted = {
      ...repo,
      get: (id: string) =>
        Effect.suspend(() => {
          this.reads += 1;
          return repo.get(id);
        }),
    };
    this.service = Effect.runSync(
      MentionsService.make.pipe(
        Effect.provide(
          Layer.mergeAll(Layer.succeed(MentionHost, host), Layer.succeed(MentionsRepository, counted), Stopping.layer),
        ),
      ),
    );
  }

  // A run's machine state, as its row keeps it.
  state(mentionId: string) {
    return mentionState(Effect.runSync(this.service.stateOf(mentionId)) ?? freshMention());
  }

  // The dispatch noted, as the service does when it arrives.
  note(m: Mention): void {
    Effect.runSync(this.service.dispatched(m));
  }

  // The job, ended by the world at the test's end.
  job(m: Mention, checkpoint: (change: Partial<Mention>) => Promise<void>, cancelled?: AbortSignal): Promise<void> {
    return this.track(Effect.runPromise(this.service.run(m, checkpoint, cancelled)));
  }

  // A run the world ends at the test's end; one a failed test never awaited ends there unreported, awaited it throws.
  track(run: Promise<void>): Promise<void> {
    this.jobs.push(run);
    run.catch(() => undefined);
    return run;
  }

  start(project: string, title: string, message: string, tier?: Tier) {
    const thread = `t${this.started.length + 1}`;
    this.started.push({ thread, project, title, message, tier });
    this.live.add(thread);
    return Promise.resolve({ thread });
  }

  send(thread: string, message: string) {
    this.sent.push([thread, message]);
    this.live.add(thread);
    return Promise.resolve({ ok: true as const });
  }

  running(thread: string) {
    return Promise.resolve(this.live.has(thread));
  }

  // what Docket runs use of T3, not mentions
  startKeyed(): Promise<{ thread: string }> {
    return Promise.reject(new Error('mentions never start a keyed chat'));
  }

  dispatch(): Promise<{ ok: true }> {
    return Promise.reject(new Error('mentions never dispatch'));
  }

  landed(): Promise<Set<string>> {
    return Promise.resolve(new Set<string>());
  }

  turn(): Promise<Turn> {
    return Promise.reject(new Error('mentions never read a turn'));
  }

  restarted(): number {
    return 0;
  }

  // T3's database: a live chat's run is going; a stopped one's was interrupted, an ended one's completed
  runs(thread: string) {
    const live = this.live.has(thread);
    const last = live ? 'running' : this.stopped.includes(thread) ? 'interrupted' : 'completed';
    return Promise.resolve({ going: live ? [{ thread, status: 'running' }] : [], last, ended: 0, restarted: 0 });
  }

  settle(thread: string) {
    this.settled.push(thread);
    return Promise.resolve();
  }

  stop(thread: string) {
    if (this.stopRefused) return Promise.reject(new Error(this.stopRefused));
    this.stopped.push(thread);
    if (!this.stopIgnored) this.live.delete(thread);
    return Promise.resolve();
  }

  activity() {
    return Promise.resolve(0);
  }

  // The chat ends, having written its reply (or nothing).
  end(thread: string, mentionId: string, reply?: string): void {
    if (reply !== undefined) {
      const path = handoff(this.ctx.paths.handoff, mentionId);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ reply }));
    }
    this.live.delete(thread);
  }

  // The mention-run job, its checkpoints kept as the queue keeps them.
  run(m: Mention): Promise<void> {
    let data = m;
    this.note(data);
    return this.job(data, (change) => {
      data = { ...data, ...change };
      return Promise.resolve();
    });
  }
}

function mention(id: string, over: Partial<Mention> = {}): Mention {
  return {
    mentionId: id,
    companion: 'maya',
    issue: {
      identifier: 'AGE-3',
      title: 'Flaky login test',
      body: 'It fails one run in ten.',
      url: 'https://hub.example/docket/AGE-3',
      board: { id: 'b1', key: 'AGE', name: 'Agentlab' },
      labels: ['bug'],
      priority: 2,
    },
    comment: {
      id: `c-${id}`,
      body: '@maya label this and say why',
      by: { kind: 'person', email: 'sara@example.com' },
      byName: 'Sara',
    },
    thread: '',
    ...over,
  };
}

function maya(ctx: TestCtx, container = '') {
  return companions.save(ctx, {
    name: 'Maya',
    handle: 'maya',
    role: 'triager',
    prompt: 'Keep the board tidy.',
    tools: ['get_issue', 'update_issue'],
    connectors: [],
    model: 'fast',
    container,
  });
}

describe('mention runs', () => {
  test("only the owner's words start a companion here", () => {
    const ctx = testCtx(); // owned by sara@example.com
    expect(fromOwner(ctx.env.owner, { kind: 'person', email: 'Sara@Example.com' })).toBe(true);
    expect(fromOwner(ctx.env.owner, { kind: 'person', email: 'omar@example.com' })).toBe(false);
    expect(fromOwner(ctx.env.owner, { kind: 'agent', agent: 'sara' })).toBe(false);
    expect(fromOwner(testCtx({ owner: '' }).env.owner, { kind: 'person', email: '' })).toBe(false);
  });

  test('a stopped run lets go at its next wait and reads nothing more', async () => {
    const w = new World();
    maya(w.ctx);
    const run = w.run(mention('m1'));
    await until(
      () => w.started.length,
      (n) => n === 1,
    ); // waiting on its chat, reading the run each pollMs
    w.reads = 0;
    await until(
      () => w.reads,
      (n) => n > 0,
    );
    w.stopping.abort();
    const outcome = await within(
      run.then(
        () => 'ended',
        (error: unknown) => error,
      ),
      1000,
    );
    expect(outcome).toBeInstanceOf(ReleasedError);
    const atStop = w.reads;
    await Bun.sleep(50); // 25 polls
    expect(w.reads).toBe(atStop);
    expect(w.state('m1')).toBe('started'); // let go, not failed
  });

  test('the companion is asked in its role, granted its chat, and its reply goes back as its comment', async () => {
    const w = new World();
    const p = maya(w.ctx, 'maya-bot');
    const run = w.run(mention('m1'));
    await until(
      () => w.started.length,
      (n) => n === 1,
    );
    const chat = w.started[0];
    expect(chat?.title).toBe('@maya on AGE-3 Flaky login test');
    expect(chat?.tier).toBe('quick');
    expect(chat?.project).toBe(w.ctx.env.workspace);
    expect(chat?.message).toContain('You are Maya, triager');
    expect(chat?.message).toContain('Keep the board tidy.');
    expect(chat?.message).toContain('> @maya label this and say why');
    expect(chat?.message).toContain(
      'Your Docket tools (the `docket` MCP server, the only ones it offers you): get_issue, update_issue.',
    );
    expect(chat?.message).toContain("Do not use the agent's connectors");
    expect(await Effect.runPromise(w.owners.speaksFor('t1'))).toBe(p.id);
    await until(
      () => w.reports.length,
      (n) => n === 1,
    );
    expect(w.reports[0]).toEqual({ id: 'm1', state: 'started', extra: { thread: 't1' } });
    w.end('t1', 'm1', 'Labelled it **flaky**.');
    await run;
    const call = w.mcp.find((m) => m.message['method'] === 'tools/call');
    expect(call).toEqual({
      thread: 't1',
      companion: 'maya',
      message: {
        jsonrpc: '2.0',
        id: 'reply-m1',
        method: 'tools/call',
        params: { name: 'comment', arguments: { issue: 'AGE-3', body: 'Labelled it **flaky**.', parent: 'c-m1' } },
      },
    });
    expect(w.reports.at(-1)).toEqual({ id: 'm1', state: 'answered', extra: { thread: 't1' } });
    expect(w.settled).toEqual(['t1']); // an answered mention's chat leaves the owner's active list
  });

  test('two companions’ chats work at once; a third mention waits for a slot', async () => {
    const w = new World();
    maya(w.ctx);
    const first = w.run(mention('m1', { root: 'r1' }));
    const second = w.run(mention('m2', { root: 'r2' }));
    const third = w.run(mention('m3', { root: 'r3' }));
    await until(
      () => w.started.length,
      (n) => n === MAX_CHATS,
    );
    await Bun.sleep(20);
    expect(w.started.length).toBe(2);
    w.end('t1', 'm1', 'One.');
    await first;
    await until(
      () => w.started.length,
      (n) => n === 3,
    );
    w.end('t2', 'm2', 'Two.');
    w.end('t3', 'm3', 'Three.');
    await Promise.all([second, third]);
    expect(
      w.reports
        .filter((r) => r.state === 'answered')
        .map((r) => r.id)
        .sort(),
    ).toEqual(['m1', 'm2', 'm3']);
  });

  test('a companion without a chat app (made on the hub) is asked the same way', async () => {
    const w = new World();
    maya(w.ctx);
    const run = w.run(mention('m1'));
    await until(
      () => w.started.length,
      (n) => n === 1,
    );
    w.end('t1', 'm1', 'Done.');
    await run;
    expect(w.reports.map((r) => r.state)).toEqual(['started', 'answered']);
  });

  test("a reply in the companion's thread goes on in the same chat", async () => {
    const w = new World();
    maya(w.ctx);
    let run = w.run(mention('m1'));
    await until(
      () => w.started.length,
      (n) => n === 1,
    );
    w.end('t1', 'm1', 'Labelled it.');
    await run;
    run = w.run(
      mention('m2', {
        root: 'c-m1',
        comment: { id: 'c-m2', body: 'why flaky?', by: { kind: 'person', email: 'sara@example.com' }, byName: 'Sara' },
      }),
    );
    await until(
      () => w.sent.length,
      (n) => n === 1,
    );
    expect(w.sent[0]?.[0]).toBe('t1');
    expect(w.sent[0]?.[1]).toContain('Sara answers in the same thread on AGE-3:\n> why flaky?');
    w.end('t1', 'm2', 'Because of the clock.');
    await run;
    expect(w.started).toHaveLength(1);
  });

  test("the agent itself answers with its own chats' tools; a silent chat fails after one reminder", async () => {
    const w = new World();
    const run = w.run(mention('m1', { companion: undefined }));
    await until(
      () => w.started.length,
      (n) => n === 1,
    );
    expect(w.started[0]?.message).toContain(`You are ${w.ctx.env.agentId}, the owner's agent`);
    expect(w.started[0]?.message).toContain('create_issue'); // every tool until the owner narrows them
    expect(await Effect.runPromise(w.owners.speaksFor('t1'))).toBe(''); // the agent's own chat
    w.end('t1', 'm1');
    await until(
      () => w.sent.length,
      (n) => n === 1,
    );
    expect(w.sent[0]?.[1]).toContain('Docket is waiting for');
    w.end('t1', 'm1');
    await run;
    expect(w.reports.at(-1)).toEqual({
      id: 'm1',
      state: 'failed',
      extra: { reason: 'the chat ended without an answer' },
    });
    expect(w.settled).toEqual(['t1']);
  });

  test('a run waits for a usage limit to lift', async () => {
    const w = new World();
    maya(w.ctx);
    w.paused = 1;
    const run = w.run(mention('m1'));
    await Bun.sleep(30);
    expect(w.started).toHaveLength(0);
    w.paused = undefined;
    await until(
      () => w.started.length,
      (n) => n === 1,
    );
    w.end('t1', 'm1', 'ok');
    await run;
  });

  test('a removed companion, a chat over an hour and a refused reply each fail with why', async () => {
    const w = new World();
    await w.run(mention('m1', { companion: 'gone' }));
    expect(w.reports.at(-1)?.extra.reason).toBe('@gone is no companion of this agent any more');
    maya(w.ctx);
    let now = 1000;
    w.ctx.now = () => now;
    const slow = w.run(mention('m2'));
    await until(
      () => w.started.length,
      (n) => n === 1,
    );
    now += 3601 * SECOND_MS;
    await slow;
    expect(w.stopped).toEqual(['t1']);
    expect(w.reports.at(-1)?.extra.reason).toBe('it took over an hour');
    w.refuseReply = 'the issue is archived';
    const refused = w.run(mention('m3'));
    await until(
      () => w.started.length,
      (n) => n === 2,
    );
    w.end('t2', 'm3', 'hi');
    await refused;
    expect(w.reports.at(-1)?.extra.reason).toBe('Docket did not take the reply: the issue is archived');
    w.stopRefused = 'T3 is down';
    const stuck = w.run(mention('m4'));
    await until(
      () => w.started.length,
      (n) => n === 3,
    );
    now += 3601 * SECOND_MS;
    await stuck;
    expect(w.reports.at(-1)?.extra.reason).toBe(
      'it took over an hour, and its T3 chat is still running (T3 is down): stop it in T3',
    );
  });

  test('an overdue chat T3 takes the stop for but keeps running is never failed as stopped: it is stuck', async () => {
    const w = new World();
    maya(w.ctx);
    let now = 1000;
    w.ctx.now = () => now;
    w.stopIgnored = true;
    const run = w.run(mention('m1'));
    await until(
      () => w.started.length,
      (n) => n === 1,
    );
    now += 3601 * SECOND_MS;
    await run;
    expect(w.stopped).toEqual(Array.from({ length: HALT_TRIES }, () => 't1'));
    expect(w.state('m1')).toBe('stuck');
    expect(w.settled).toEqual([]); // its chat still runs: it stays in the owner's list until they stop it
    expect(w.reports.at(-1)?.extra.reason).toBe(
      'it took over an hour, and its T3 chat is still running (T3 still shows running: the chat (status running)): ' +
        'stop it in T3',
    );
  });

  test('a cancelled run stops its chat in a job of its own and fails once T3 shows it settled', async () => {
    const w = new World();
    maya(w.ctx);
    const m = mention('m1');
    const cancelled = new AbortController();
    w.note(m);
    const job = w.job(m, () => Promise.resolve(), cancelled.signal);
    await until(
      () => w.started.length,
      (n) => n === 1,
    );
    cancelled.abort('owner');
    await Effect.runPromise(w.service.cancel({ ...m, thread: 't1' }, 'owner'));
    await job; // the cancelled job sees its run taken over and ends, sending nothing
    expect([w.stopJobs, w.sent, w.state('m1')]).toEqual([['m1'], [], 'stopping']);
    await w.run({ ...m, thread: 't1' }); // the stop job
    expect(w.stopped).toEqual(['t1']);
    expect(w.reports.at(-1)).toEqual({ id: 'm1', state: 'failed', extra: { reason: 'cancelled by owner' } });
    const fresh = mention('m2');
    w.note(fresh);
    await Effect.runPromise(w.service.cancel(fresh, 'owner')); // no chat yet: failed at once
    expect([w.stopJobs, w.reports.at(-1)?.extra.reason]).toEqual([['m1'], 'cancelled by owner']);
  });

  test('a row saved overdue, before stopping and confirming, comes back stopping and sends its stop', async () => {
    const w = new World();
    maya(w.ctx);
    const m = mention('m1');
    w.note(m);
    const context = { thread: 't5', startedMs: 1000, reply: '', why: '' };
    w.db
      .update(rows)
      .set({ state: 'overdue' as 'stopping', context })
      .where(eq(rows.mentionId, 'm1'))
      .run();
    w.live.add('t5');
    await w.run(m);
    expect(w.stopped).toEqual(['t5']);
    expect(w.reports.at(-1)?.extra.reason).toBe('it took over an hour');
  });

  test('a run picked up again after a crash posts the reply its machine kept, without a new chat', async () => {
    const w = new World();
    maya(w.ctx);
    const m = mention('m1');
    w.note(m);
    const context = { thread: 't7', startedMs: 1000, reply: 'kept', why: '' };
    w.db.update(rows).set({ state: 'replied', context }).where(eq(rows.mentionId, 'm1')).run();
    await w.run(m);
    expect(w.started).toHaveLength(0);
    expect(w.mcp.find((x) => x.message['method'] === 'tools/call')?.thread).toBe('t7');
    expect(w.reports.at(-1)).toEqual({ id: 'm1', state: 'answered', extra: { thread: 't7' } });
    expect(w.state('m1')).toBe('answered');
    await w.run(m); // an answered run is over
    expect(w.reports).toHaveLength(1);
  });

  test('a row from before machines comes back in its state, its chat from the row', async () => {
    const w = new World();
    maya(w.ctx);
    const m = mention('m1');
    w.note(m);
    w.db
      .update(rows)
      .set({ state: 'started', thread: 't9', context: null, atMs: w.ctx.now() })
      .where(eq(rows.mentionId, 'm1'))
      .run();
    w.live.add('t9');
    const run = w.run(m);
    await Bun.sleep(20);
    w.end('t9', 'm1', 'from before');
    await run;
    expect(w.started).toHaveLength(0);
    expect(w.reports.at(-1)).toEqual({ id: 'm1', state: 'answered', extra: { thread: 't9' } });
  });
});
