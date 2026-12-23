// A Docket run's world for tests: the core's services as fakes (T3 as its database shows chats and their runs, the
// Docket link, GitHub, the run's jobs) on one TestClock. A test moves the world (a chat ends, T3 restarts, its owner
// stops a chat) and runs what the queue's workers would (`settle`, `later`); every unit runs through core `run`.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { Clock, Duration, Effect, Exit, Layer, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { initLogger } from 'evlog';
import { createMemoryDrain, readMemoryLogs } from 'evlog/memory';
import { STALL_MS, type Stage } from '@agentlab/core/docket-model';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { DEFAULT_SETTINGS, type ModelSettings, type Resolved } from '@agentlab/core/models';
import { begin, save, stageOf, type SavedRun } from '#backend/src/features/runs/machine.ts';
import type { WorkspaceRepo } from '@agentlab/core/docket-repo';
import {
  endedHow,
  NotSettled,
  T3Refused,
  T3Unreachable,
  type ChatRuns,
  type Start,
  type T3Client,
  type Tree,
  type Turn,
} from '@agentlab/t3';
import { stubClient } from '#tests/support/t3/testing.ts';
import { effects } from '#tests/support/accounts/tables.ts';
import { Database, MIGRATIONS } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';
import { noChats, RunsRepository, type RunChats, type StoredRun } from '#backend/src/features/runs/index.ts';
import { testCtx, type TestCtx } from './agent.ts';
import type { Chats } from '#backend/src/features/chats/index.ts';
import type { Lane, ReportInput } from '#backend/src/features/runs/utils/owed.ts';
import {
  folder,
  type Brief,
  type Dispatch,
  type Facts,
  type PipelineDeps,
} from '#backend/src/features/runs/utils/pipeline.ts';
import { drain } from '#backend/src/features/runs/utils/effects.ts';
import { RunsFolderService } from '#backend/src/features/runs/folder.service.ts';
import { DocketRefused, LinkDown } from '#backend/src/features/runs/errors.ts';
import { tick } from '#backend/src/features/runs/utils/reconcile.ts';
import {
  Deps,
  GitHub,
  Jobs,
  Link,
  liveLayer,
  storageLayer,
  T3,
  unit,
  type DocketLink,
  type Services,
} from '#backend/src/features/runs/utils/services.ts';
import type { DocketError } from '#backend/src/features/runs/errors.ts';
import type { Fields } from '#backend/src/features/runs/utils/log.ts';
import { loadedOf } from '#backend/src/features/runs/utils/moves.ts';

// A unit of the core run with the world's services (or the live ones); a cancel of `signal` interrupts it. Its failure
// rejects.
export function run<A>(
  d: PipelineDeps,
  action: string,
  fields: Fields,
  program: Effect.Effect<A, DocketError, Services>,
  signal?: AbortSignal,
): Promise<A> {
  const provided = unit(action, fields, program).pipe(Effect.provide(d.layer ?? liveLayer(d)));
  return Effect.runPromise(provided, signal ? { signal } : undefined);
}

export const START_MS = Date.UTC(2026, 11, 7, 9); // the TestClock's start: a real date, so every epoch is past 0

const LOG_STORE = 'docket-test';

// The core's wide events go to memory, not the test's output: call in beforeAll, and `loudLog` in afterAll.
export function quietLog(): void {
  initLogger({ env: { service: 'accounts' }, silent: true, drain: createMemoryDrain({ store: LOG_STORE }) });
}
export function loudLog(): void {
  initLogger({ env: { service: 'accounts' } });
}
export function logged(action: string) {
  return readMemoryLogs({ store: LOG_STORE }).filter(
    (e) => e['action'] === `docket.${action}` || e['message'] === action,
  );
}

interface T3Run {
  id: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  requested: number; // epoch s
  ended: number; // epoch s, 0 while it goes
  continuation: boolean;
  byOwner: boolean;
}

export interface FakeChat {
  thread: string;
  key: string; // the start's key ('' : started some other way)
  project: string;
  title: string;
  message: string;
  model: boolean | { model: string; effort: string };
  tree: Tree;
  runs: T3Run[];
  gone: '' | 'archived' | 'deleted';
}

// T3 as its database shows chats: each message starts a run; runs end by finishing, a stop, or a restart's cut.
export class FakeT3 {
  chats: FakeChat[] = [];
  messages: { thread: string; key: string; text: string; at: number }[] = []; // in the order T3 took them
  started = 0; // when the running server started (epoch ms, 0: unknown)
  downUntil = 0; // T3 is down (restarting) until then: every call fails as unreachable
  refusals: string[] = []; // the next sends and starts T3 refuses, each saying one of these
  landsAnyway = false; // a refused message was taken all the same (an answer lost to a timeout)
  stopRefused = ''; // T3 refuses a stop, saying this
  stopIgnored = false; // T3 takes a stop, but the run goes on
  stops: string[] = []; // the chats a stop was asked for
  settledChats: string[] = []; // the chats put out of the owner's active list, in order
  private runs = 0;

  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  chat(thread: string): FakeChat {
    const found = this.chats.find((c) => c.thread === thread);
    if (!found) throw new Error(`no chat ${thread}`);
    return found;
  }

  sent(thread?: string): string[] {
    return this.messages.filter((m) => !thread || m.thread === thread).map((m) => m.text);
  }

  private run(chat: FakeChat, over: Partial<T3Run> = {}): void {
    if (this.going(chat)) return; // a message while a turn runs joins it
    this.runs += 1;
    chat.runs.push({
      id: `r${this.runs}`,
      status: 'running',
      requested: this.now(),
      ended: 0,
      continuation: false,
      byOwner: false,
      ...over,
    });
  }

  private going(chat: FakeChat): T3Run | undefined {
    return chat.runs.find((r) => r.status === 'running');
  }

  private settle(chat: FakeChat, status: T3Run['status']): void {
    const r = this.going(chat);
    if (r) Object.assign(r, { status, ended: this.now() });
  }

  // --- what a test does to T3 ---

  finish(thread: string, status: 'completed' | 'failed' = 'completed'): void {
    this.settle(this.chat(thread), status);
  }

  ownerStops(thread: string): void {
    this.settle(this.chat(thread), 'interrupted');
  }

  ownerWrites(thread: string, text = 'carry on'): void {
    const chat = this.chat(thread);
    this.messages.push({ thread, key: '', text, at: this.now() });
    this.run(chat, { byOwner: true });
  }

  // T3 goes down for downS: the runs going are cancelled; it is back with a new start time
  restart(downS = 10): void {
    for (const chat of this.chats) this.settle(chat, 'cancelled');
    this.downUntil = this.now() + downS * SECOND_MS;
    this.started = this.downUntil;
  }

  // T3 continues a turn its restart cut, by itself
  continues(thread: string): void {
    this.run(this.chat(thread), { continuation: true });
  }

  archive(thread: string): void {
    this.chat(thread).gone = 'archived';
  }

  // --- the T3 service ---

  private down(label: string): T3Unreachable | undefined {
    return this.now() < this.downUntil ? T3Unreachable.of(`${label}: ECONNREFUSED (T3 is restarting)`) : undefined;
  }

  private refused(label: string): T3Refused | undefined {
    const why = this.refusals.shift();
    return why === undefined ? undefined : T3Refused.of(`${label}: ${why}`);
  }

  private dispatch(thread: string, key: string, text: string): Effect.Effect<void, T3Unreachable | T3Refused> {
    return Effect.suspend(() => {
      const failure = this.down('send a message') ?? this.refused('send a message');
      if (failure && !this.landsAnyway) return Effect.fail(failure);
      if (!this.messages.some((m) => m.key === key)) {
        this.messages.push({ thread, key, text, at: this.now() });
        this.run(this.chat(thread));
      }
      return failure ? Effect.fail(failure) : Effect.void;
    });
  }

  private send(thread: string, text: string): Effect.Effect<void, T3Unreachable | T3Refused> {
    return Effect.suspend(() => {
      const failure = this.down('send a message') ?? this.refused('send a message');
      if (failure) return Effect.fail(failure);
      this.messages.push({ thread, key: '', text, at: this.now() });
      this.run(this.chat(thread));
      return Effect.void;
    });
  }

  tiers: Resolved | undefined; // what T3 reports for the tiers (none: reviews are not sized)

  readonly service: T3Client = stubClient({
    tiers: Effect.suspend(() => Effect.succeed(this.tiers)),
    start: (s: Start) =>
      Effect.suspend(() => {
        const failure = this.down('start a chat') ?? this.refused('start a chat');
        if (failure) return Effect.fail(failure);
        const key = s.key?.key ?? '';
        const made = this.chats.find((c) => c.key === key);
        if (made) return Effect.succeed(made.thread);
        const message = s.prompt;
        const chat: FakeChat = {
          thread: `t${this.chats.length + 1}`,
          key,
          project: s.project,
          title: s.title,
          message,
          model: s.model?.kind === 'tier' ? { model: s.model.tier, effort: s.model.effort ?? 'default' } : false,
          tree: s.tree ?? { branch: '' },
          runs: [],
          gone: '',
        };
        this.chats.push(chat);
        this.messages.push({ thread: chat.thread, key, text: message, at: this.now() });
        this.run(chat);
        return Effect.succeed(chat.thread);
      }),
    message: (thread: string, text: string, key?: string) =>
      Effect.as(key ? this.dispatch(thread, key, text) : this.send(thread, text), { delivery: '' }),
    landed: (keys: readonly string[]) =>
      Effect.suspend(() => {
        const failure = this.down('read its messages');
        if (failure) return Effect.fail(failure);
        return Effect.succeed(new Set(keys.filter((k) => this.messages.some((m) => m.key === k))));
      }),
    turn: (thread: string) =>
      Effect.suspend(() => {
        const failure = this.down('read its turn');
        return failure ? Effect.fail(failure) : Effect.succeed(this.turnOf(thread));
      }),
    runs: (thread: string) =>
      Effect.suspend(() => {
        const failure = this.down('read its runs');
        return failure ? Effect.fail(failure) : Effect.succeed(this.runsOf(thread));
      }),
    interrupt: (thread: string) =>
      Effect.suspend((): Effect.Effect<void, T3Unreachable | T3Refused> => {
        const failure = this.down('stop a chat');
        if (failure) return Effect.fail(failure);
        if (this.stopRefused) return Effect.fail(T3Refused.of(`stop a chat: ${this.stopRefused}`));
        this.stops.push(thread);
        if (!this.stopIgnored) this.settle(this.chat(thread), 'interrupted');
        return Effect.void;
      }),
    // no run of the chat going (it and the chats it started)
    settled: (thread: string) =>
      Effect.suspend(() =>
        this.runsOf(thread).going.length ? Effect.fail(NotSettled.of('a run is going')) : Effect.void,
      ),
    settle: (thread: string) =>
      Effect.sync(() => {
        this.settledChats.push(thread);
      }),
    restarted: Effect.sync(() => this.started),
  });

  private newest(chat: FakeChat): T3Run | undefined {
    const at = (r: T3Run) => r.ended || r.requested;
    return chat.runs.toSorted((a, b) => at(b) - at(a) || b.requested - a.requested)[0];
  }

  turnOf(thread: string): Turn {
    const chat = this.chat(thread);
    const newest = this.newest(chat);
    const going = chat.runs.filter((r) => r.status === 'running').map(() => ({ thread, status: 'running' }));
    // its runs and its messages (one sent into a running turn is activity too)
    const said = this.messages.filter((m) => m.thread === thread).map((m) => m.at);
    const activity = Math.max(0, ...said, ...chat.runs.map((r) => Math.max(r.requested, r.ended)));
    const base = {
      run: newest?.id ?? '',
      status: newest?.status ?? '',
      ended: newest?.ended ?? 0,
      continuation: newest?.continuation ?? false,
      byOwner: newest?.byOwner ?? false,
      going,
      activity,
      gone: chat.gone,
    };
    if (going.length) return { state: 'running', ...base };
    if (!newest) return { state: 'none', ...base };
    return {
      state: endedHow({ status: newest.status, requested: newest.requested, ended: newest.ended }, this.started),
      ...base,
    };
  }

  runsOf(thread: string): ChatRuns {
    const chat = this.chat(thread);
    const newest = this.newest(chat);
    return {
      going: chat.runs.filter((r) => r.status === 'running').map(() => ({ thread, status: 'running' })),
      last: newest?.status ?? '',
      ended: newest?.ended ?? 0,
      restarted: this.started,
    };
  }
}

// The Docket service at the other end of the link: what it got, in order, and its own rule (a seq it has changes nothing).
export class FakeLink {
  got: (ReportInput & { seq?: number })[] = [];
  seen = new Map<string, number>(); // the newest seq taken, per run
  down = false;
  refuse: (input: ReportInput) => string = () => '';
  splits: { runId: string; parts: { key: string; title: string; body: string }[] }[] = [];
  issues: Record<string, Brief> = {}; // Docket's issues by id, as it has them now
  noIssueCall = false; // a Docket from before the issue call (it answers 404, which the agent reads as none)
  asked: string[] = []; // the ids of the issues asked for, in order

  readonly service: DocketLink = {
    issue: (id: string) =>
      Effect.suspend((): Effect.Effect<Brief | undefined, LinkDown> => {
        this.asked.push(id);
        if (this.down) return Effect.fail(LinkDown.of('issue: not linked right now'));
        return Effect.succeed(this.noIssueCall ? undefined : this.issues[id]);
      }),
    report: (input: ReportInput & { seq?: number }) =>
      Effect.suspend((): Effect.Effect<void, LinkDown | DocketRefused> => {
        if (this.down) return Effect.fail(LinkDown.of('report: not linked right now'));
        const why = this.refuse(input);
        if (why) return Effect.fail(DocketRefused.of(`report: ${why}`));
        const seq = input.seq ?? 0;
        if (seq && seq <= (this.seen.get(input.runId) ?? 0)) return Effect.void;
        this.seen.set(input.runId, seq);
        this.got.push(input);
        return Effect.void;
      }),
    split: (input: { runId: string; parts: { key: string; title: string; body: string }[] }) =>
      Effect.suspend(() => {
        if (this.down) return Effect.fail(LinkDown.of('split: not linked right now'));
        if (!this.splits.some((s) => s.runId === input.runId)) this.splits.push(input);
        return Effect.succeed({ issues: input.parts.map((_, i) => `AGE-${i + 10}`) });
      }),
  };

  stages(runId = 'run1'): string[] {
    return this.got.filter((r) => r.runId === runId).map((r) => r.stage);
  }

  last(runId = 'run1') {
    return this.got.findLast((r) => r.runId === runId);
  }

  lastAsk(runId = 'run1') {
    return this.got.findLast((r) => r.runId === runId && r.ask)?.ask;
  }
}

// GitHub as `gh` answers for one PR (acme/app#12).
export class FakeGitHub {
  calls: string[][] = [];
  pr = {
    state: 'OPEN',
    isDraft: true,
    statusCheckRollup: [{ conclusion: 'SUCCESS' }] as {
      conclusion: string;
      status?: string;
      name?: string;
      detailsUrl?: string;
    }[],
    files: [{ path: 'app/login.py' }],
    headRefOid: 'c0ffee1',
  };
  prFiles = [{ filename: 'src/app.ts', status: 'modified', additions: 3, deletions: 1, patch: '@@ -1 +1 @@' }];
  mergeOk = true;
  merges: string[][] = []; // each `gh pr merge` whole

  answer(args: string[]): { code: number; out: string } {
    this.calls.push(args.slice(0, 2));
    if (args[0] === 'pr' && args[1] === 'view') return { code: 0, out: JSON.stringify(this.pr) };
    if (args[0] === 'pr' && args[1] === 'ready') this.pr.isDraft = false;
    if (args[0] === 'api' && args[1]?.includes('/pulls/12/files'))
      return { code: 0, out: JSON.stringify(this.prFiles) };
    if (args[0] === 'api' && args[1]?.endsWith('/pulls/12')) {
      return {
        code: 0,
        out: JSON.stringify({ title: 'Fix login', body: 'It redirects once.', changed_files: this.prFiles.length }),
      };
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      this.merges.push(args);
      if (!this.mergeOk) return { code: 1, out: 'Resource not accessible by integration' };
      const head = args[args.indexOf('--match-head-commit') + 1];
      if (head !== this.pr.headRefOid) return { code: 1, out: 'Head branch was modified' };
      this.pr.state = 'MERGED';
    }
    return { code: 0, out: '' };
  }

  readonly service = { gh: (args: string[]) => Effect.sync(() => this.answer(args)) };
}

// The run's jobs: a kick asks for a tick, a drain for a lane's effects; `settle` runs them as the workers do.
export class FakeJobs {
  ticks = new Map<string, number>(); // run -> when its tick is due (epoch ms)
  lanes = new Map<string, number>(); // `${run} ${lane}` -> when due (epoch ms)
  kicks: { runId: string; delayMs: number }[] = [];

  private readonly nowMs: () => number;

  constructor(nowMs: () => number) {
    this.nowMs = nowMs;
  }

  readonly service = {
    kick: (runId: string, delayMs = 0) =>
      Effect.sync(() => {
        this.kicks.push({ runId, delayMs });
        this.ticks.set(runId, Math.min(this.ticks.get(runId) ?? Infinity, this.nowMs() + delayMs));
      }),
    drain: (runId: string, lane: Lane, delayMs = 0) =>
      Effect.sync(() => {
        const key = `${runId} ${lane}`;
        this.lanes.set(key, Math.min(this.lanes.get(key) ?? Infinity, this.nowMs() + delayMs));
      }),
  };
}

export const PLAN = {
  plan: ['Read the redirect', 'Fix it', 'Test it'],
  risk: 'low',
  reasons: ['small'],
  touches: ['app/login.py'],
};
export const PR = {
  pr: 'acme/app#12',
  pr_url: 'https://github.com/acme/app/pull/12',
  steps: [
    { step: 1, done: true },
    { step: 2, done: true },
    { step: 3, done: true },
  ],
};

// A dispatch as the service sends it: the issue whole.
export type FullDispatch = Dispatch & { issue: Brief };

export function dispatch(over: Partial<FullDispatch> = {}, settings: Partial<Dispatch['settings']> = {}): FullDispatch {
  return {
    runId: 'run1',
    issue: {
      identifier: 'AGE-1',
      title: 'Fix login',
      body: 'The login redirects twice.',
      url: 'https://hub.example/docket/AGE-1',
      board: { id: 'b1', key: 'AGE', name: 'Agentlab' },
      labels: [],
      priority: 2,
    },
    hints: { comments: [], links: [] },
    settings: { plans: 'risky', merge: 'ask', rounds: 3, ...settings },
    resume: false,
    earlier: [],
    ...over,
  };
}

// What a run's row keeps of its machine, at `stage` (a new run's context; its table checks what is written).
export function savedAt(stage: Stage): SavedRun {
  return { ...save(begin(dispatch().settings)), stage };
}

export class World {
  readonly ctx: TestCtx;
  readonly clock: TestClock.TestClock;
  readonly t3: FakeT3;
  readonly link = new FakeLink();
  readonly github = new FakeGitHub();
  readonly jobs: FakeJobs;
  readonly deps: PipelineDeps;
  repos: WorkspaceRepo[] = [{ folder: 'app', github: 'acme/app' }];
  files: Record<string, string[]> = {};
  answer = ''; // what the quick model call answers
  bot = false; // the owner has a companion bot that reviews as its GitHub App
  reviews: ModelSettings['uses']['reviews'] = 'orchestrator'; // what the owner's settings say reviews run as
  rungs: Record<string, string | null> = {};
  asked: string[] = []; // what the quick model call was asked
  asks: string[] = []; // the review ladder's rungs asked, in order
  paused: number | undefined; // a usage limit holds the agent until then (epoch ms)
  ioMs = 0; // real time a unit gets for each second of the clock: real IO (the e2e's socket) needs some
  io = 0; // calls out on real time (the e2e's live T3) not answered yet

  // `call` counted as out on real time until it ends, however it ends (a timeout interrupts it).
  real<A, E, R>(call: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      this.io += 1;
      return call.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            this.io -= 1;
          }),
        ),
      );
    });
  }
  private readonly closeDb: () => void;
  private readonly scope: Scope.Closeable;

  // A world on a TestClock of its own, at START_MS.
  static async open(): Promise<World> {
    const scope = Scope.makeUnsafe();
    const clock = await Effect.runPromise(TestClock.make().pipe(Scope.provide(scope)));
    await Effect.runPromise(clock.setTime(START_MS));
    return new World(clock, scope);
  }

  private constructor(clock: TestClock.TestClock, scope: Scope.Closeable) {
    this.ctx = testCtx();
    this.clock = clock;
    this.scope = scope;
    this.t3 = new FakeT3(() => this.nowMs());
    this.jobs = new FakeJobs(() => this.nowMs());
    const { db, close } = openMigrated(join(this.ctx.paths.state, 'runs.db'), MIGRATIONS.accounts);
    this.closeDb = close;
    const stub = () => {
      throw new Error('the fake T3 layer answers this');
    };
    const deps: PipelineDeps = {
      ctx: this.ctx,
      db,
      chats: new Proxy({}, { get: () => stub }) as Chats,
      gh: (args) => Promise.resolve(this.github.answer(args)),
      kick: () => Promise.resolve(),
      drain: () => Promise.resolve(),
      link: () => undefined,
      role: () => undefined,
      hasBot: () => this.bot,
      pausedUntil: () => Promise.resolve(this.paused),
      workspace: {
        repos: () => Promise.resolve(this.repos),
        files: (dir) => Promise.resolve(this.files[dir] ?? []),
        about: (dir) => `  Top level: ${(this.files[dir] ?? []).join(', ')}`,
      },
      ask: (prompt) => {
        this.asked.push(prompt);
        return Promise.resolve(this.answer);
      },
      rung: (_prompt, rung) => {
        this.asks.push(rung);
        return Promise.resolve(this.rungs[rung] ?? null);
      },
      modelSettings: () => ({ ...DEFAULT_SETTINGS, uses: { ...DEFAULT_SETTINGS.uses, reviews: this.reviews } }),
      pollMs: 2000,
      pickupMs: 300 * SECOND_MS,
      companionWaitMs: 900 * SECOND_MS, // past twice the pickup window; short, as every simulated look costs real time
      stallMs: STALL_MS,
    };
    this.deps = deps;
    this.useT3(this.t3.service);
  }

  // The T3 the core's units reach: the fake by default, the live service over a simulated T3 in the e2e.
  useT3(service: T3Client): void {
    this.deps.layer = Layer.mergeAll(
      Layer.succeed(Deps, this.deps),
      Layer.succeed(T3, service),
      Layer.succeed(Link, this.link.service),
      Layer.succeed(GitHub, this.github.service),
      Layer.succeed(Jobs, this.jobs.service),
      Layer.succeed(Clock.Clock, this.clock),
      RunsFolderService.layer,
      storageLayer(this.deps.db),
    ) as Layer.Layer<Services>;
  }

  async close(): Promise<void> {
    await Effect.runPromise(Scope.close(this.scope, Exit.void));
    this.closeDb();
  }

  nowMs(): number {
    return this.clock.currentTimeMillisUnsafe();
  }

  // Time goes on (what sleeps in a unit wakes as it passes).
  async pass(duration: Duration.Input): Promise<void> {
    await Effect.runPromise(this.clock.adjust(duration));
  }

  // One unit of the core, as its worker runs it: the clock moves a second at a time while it sleeps (a blip's retry).
  async do<A>(action: string, program: Effect.Effect<A, unknown, Services>): Promise<A> {
    let done = false;
    const finished = () => done;
    const work = run(this.deps, action, {}, program as Effect.Effect<A, never, Services>).finally(() => {
      done = true;
    });
    for (let spins = 0; spins < 600; spins += 1) {
      await Bun.sleep(this.ioMs);
      while (this.io > 0) await Bun.sleep(1); // the clock stands still while real IO is out, so no timeout fires early
      if (finished()) break;
      await this.pass('1 second');
    }
    return work;
  }

  // Runs every due job (lanes, then ticks) until none is due: what the workers do between two looks.
  async settle(rounds = 60): Promise<void> {
    for (let n = 0; n < rounds; n += 1) {
      const now = this.nowMs();
      const lanes = [...this.jobs.lanes].filter(([, at]) => at <= now);
      const ticks = [...this.jobs.ticks].filter(([, at]) => at <= now);
      if (!lanes.length && !ticks.length) return;
      for (const [key] of lanes) {
        this.jobs.lanes.delete(key);
        const [runId = '', lane = 't3'] = key.split(' ');
        const due = await this.do('effects', drain(runId, lane as Lane));
        if (due !== undefined) this.jobs.lanes.set(key, due);
      }
      for (const [runId] of ticks) {
        this.jobs.ticks.delete(runId);
        const next = await this.do('tick', tick(runId));
        if (next !== undefined && !this.jobs.ticks.has(runId)) this.jobs.ticks.set(runId, this.nowMs() + next);
      }
    }
    throw new Error('the run never settled');
  }

  // Time passes, and every job that came due on the way runs.
  async later(duration: Duration.Input): Promise<void> {
    const end = this.nowMs() + Duration.toMillis(Duration.fromInputUnsafe(duration));
    for (;;) {
      await this.settle();
      const due = Math.min(...this.jobs.ticks.values(), ...this.jobs.lanes.values());
      if (due > end) break;
      await this.pass(Math.max(due - this.nowMs(), 0));
    }
    await this.pass(Math.max(end - this.nowMs(), 0));
    await this.settle();
  }

  // Only the reports owed so far reach Docket (the link lanes drain, nothing else runs).
  async deliver(): Promise<void> {
    for (const [key] of [...this.jobs.lanes].filter(([k]) => k.endsWith(' link'))) {
      this.jobs.lanes.delete(key);
      await this.do('effects', drain(key.split(' ')[0] ?? '', 'link'));
    }
  }

  // The run's next look (pollMs on), and all it sets off.
  async look(): Promise<void> {
    await this.later(this.deps.pollMs);
  }

  // The chat hands `name` over (card.json, review.json), then its turn ends.
  hand(thread: string, name: string, data: unknown, runId = 'run1'): void {
    const dir = folder(this.deps, runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), JSON.stringify(data));
    this.t3.finish(thread);
  }

  stage(runId = 'run1'): Stage | undefined {
    const run = this.loaded(runId);
    return run && stageOf(run.snapshot);
  }

  loaded(runId = 'run1') {
    const row = this.row(runId);
    return row && loadedOf(row);
  }

  facts(runId = 'run1'): Facts | undefined {
    return this.loaded(runId)?.facts;
  }

  // the chats `chats` binds to the run
  chats(runId = 'run1'): RunChats {
    return this.loaded(runId)?.chats ?? noChats();
  }

  outbox(runId = 'run1') {
    return this.deps.db.select().from(effects).where(eq(effects.runId, runId)).orderBy(asc(effects.id)).all();
  }

  row(runId = 'run1'): StoredRun | undefined {
    const layer = RunsRepository.layer.pipe(Layer.provide(Database.layer(this.deps.db)));
    return Effect.runSync(RunsRepository.use((repo) => repo.row(runId)).pipe(Effect.provide(layer)));
  }
}
