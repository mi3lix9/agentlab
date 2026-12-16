// The one T3 client: every service that controls T3 (Accounts' Docket runs, resumer, bridge and watches, the
// companion) goes through it. Each operation is an Effect with typed failures and one evlog wide event (`t3.<action>`:
// the chat, the action, its outcome and duration, and on failure why and how to fix it). Only the agent's Accounts app
// makes one: reads need T3's userdata folder and database, actions its CLI, RPC and supervisord.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checksRoot, isOpenChat, newestOwnerChat, readT3, type T3 as Db, type T3DbError } from './db/index.ts';
import {
  childrenOf,
  hasRunGoing,
  lastActivity,
  markedLineage,
  modelOf,
  modeOf,
  pendingOf,
  projectsOf,
  runsOf,
  runStatusOf,
  submittedBy,
  wasCompacted,
  type Pending,
  type RunsRead,
} from './db/chats.ts';
import type { Routing } from '@agentlab/core/bridge';
import type { Activity, Project, WatchAsk, Watched, WorktreeUse } from '@agentlab/core/runtime';
import { activity, NO_CHATS } from './db/activity.ts';
import { chatRecord, readChats, routing, type ChatsRead } from './db/snapshot.ts';
import { chatStates, type ChatState } from './db/states.ts';
import { limited, settled, SETTLED_BY, type Limited } from './db/stopped.ts';
import { landed, readTurn, startedWith } from './db/turns.ts';
import { watch } from './db/watch.ts';
import { busy, chatWorktrees, inflight, worktrees } from './db/worktrees.ts';
import type { ModelSettings, Resolved } from '@agentlab/core/models';
import type { Pick } from '@agentlab/platform/review/triage';
import { Context, Duration, Effect, Layer } from 'effect';
import * as cli from './cli.ts';
import { turnOf, type Turn } from './ended.ts';
import { failure, NotSettled, T3Refused, T3Unreachable, WorktreeNotRemoved } from './errors.ts';
import { addProject, notice, startInProject, type NoticeAsk, type NoticeSent, type ProjectChat } from './host.ts';
import { defaultSelection, modelArgs, modelId, type Model } from './models.ts';
import { op } from './op.ts';
import { asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { environmentId, serverStarted, type Json } from './runtime.ts';
import { restart, up } from './server.ts';
import { providerTiers, tiers } from './tiers.ts';

export type { Pending, Turn, Watched, WatchAsk, Model, Pick, ProjectChat, ChatsRead, ChatState, NoticeAsk, NoticeSent };
export type { Exec, ExecOptions, Run } from './cli.ts';

// Where T3's files are: enough for reads.
export interface Where {
  userdata: string; // T3's userdata folder (~/.t3/userdata): its runtime file, settings, environment id
  db: string; // its database (statev2.sqlite)
}

// Where T3 is and how to run it: enough for actions too.
export interface Config extends Where, cli.Reach {
  state: string; // a private folder of agentlab's own, for files T3's CLI reads (a check's schema)
  modelSettings?: () => ModelSettings; // the owner's model settings (Accounts' models feature); the defaults when none
  url: string; // T3's server, e.g. http://127.0.0.1:3773
  supervisor: string; // the supervisord.conf that runs T3's server
}

export interface ChatRuns extends RunsRead {
  restarted: number; // when the running T3 server started (epoch ms, 0: unknown)
}

// A worktree T3 makes for a new chat: on `branch`, from `base` (the project's default branch when none).
export interface Tree {
  branch: string;
  base?: string;
}

export interface Start {
  project: string;
  title: string; // cut to 120
  prompt: string;
  model?: Model; // T3's own default when none
  tree?: Tree; // the chat runs in a worktree T3 makes and keeps
  // a start that was cut off (a timeout, a restart) is found instead of made again: its chat, titled the same since
  // `since` (epoch ms), whose first message carries the key
  key?: { key: string; since: number };
  wait?: boolean; // T3 answers once the first turn is over
}

// Each check chat of a watch runs in it: Claude in its default permission mode, Codex untrusted in a read-only sandbox,
// so every tool that isn't plainly read-only waits on an answer.
export const APPROVAL_REQUIRED = 'approval-required';

export const SETTLE_WAIT_MS = 20 * SECOND_MS; // how long a stopped chat is read for before it counts as still running
const ROUTING_CHATS = 1500; // the newest chats a companion's routing learns its projects' words from

export interface T3Reads {
  restarted: Effect.Effect<number>; // when the running T3 server started (epoch ms, 0: unknown)
  turn(thread: string): Effect.Effect<Turn, T3Unreachable>;
  runs(thread: string): Effect.Effect<ChatRuns, T3Unreachable>;
  running(thread: string): Effect.Effect<boolean, T3Unreachable>; // a run of its own has no finished status
  children(thread: string): Effect.Effect<string[], T3Unreachable>;
  // `mark` is in one of the first messages of the chat, or of the chat that started it, and so on up
  marked(thread: string, mark: string): Effect.Effect<boolean, T3Unreachable>;
  activity(thread: string): Effect.Effect<number, T3Unreachable>; // its or a child's newest activity (epoch ms)
  landed(keys: readonly string[]): Effect.Effect<ReadonlySet<string>, T3Unreachable>; // keyed messages T3 has
  // the chat and the chats it started show no run going within waitMs (read each second): NotSettled when they still do
  settled(thread: string, waitMs?: number): Effect.Effect<void, T3Unreachable | NotSettled>;
  // any other read of T3's database, by one of db/'s queries
  read<A>(what: string, query: (db: Db) => Effect.Effect<A, T3DbError>): Effect.Effect<A, T3Unreachable>;
}

export interface T3Client extends T3Reads {
  start(start: Start): Effect.Effect<string, T3Unreachable | T3Refused>; // its thread
  // a message into the chat (queued behind a running turn); with a key, sent once however often it is asked
  message(thread: string, text: string, key?: string): Effect.Effect<{ delivery: string }, T3Unreachable | T3Refused>;
  nudge(thread: string, text: string): Effect.Effect<void, T3Unreachable | T3Refused>; // carry an idle chat on
  // T3's Stop (its run, what is queued after it, the chats it started), confirmed once T3 shows it settled
  stop(thread: string, waitMs?: number): Effect.Effect<void, T3Unreachable | T3Refused | NotSettled>;
  interrupt(thread: string): Effect.Effect<void, T3Unreachable | T3Refused>; // the same Stop, unconfirmed
  answer(thread: string, text: string): Effect.Effect<boolean, T3Unreachable | T3Refused>; // false: nothing asked
  configure(thread: string, selection: Json): Effect.Effect<void, T3Unreachable | T3Refused>; // next turn's model
  archive(thread: string): Effect.Effect<void, T3Unreachable | T3Refused>;
  settle(thread: string): Effect.Effect<void, T3Unreachable | T3Refused>; // out of the owner's way, still there
  unsettle(thread: string): Effect.Effect<void, T3Unreachable | T3Refused>; // back in the owner's active list
  setMode(thread: string, mode: string): Effect.Effect<void, T3Unreachable | T3Refused>;
  respond(
    thread: string,
    requestId: string,
    decision: 'accept' | 'decline',
  ): Effect.Effect<void, T3Unreachable | T3Refused>;
  // a check turn whose answer T3 holds to `schema`: the run it started
  ask(thread: string, text: string, schema: Json): Effect.Effect<string, T3Unreachable | T3Refused>;
  // a watch's check chat in `folder`, a path inside `root`, the one T3 project ("Watch checks") all check chats share,
  // made first; on T3's quick model: its first turn `primer` (waited for), then it is held to approval-required mode;
  // its thread and the model it runs
  startCheck(
    root: string,
    folder: string,
    title: string,
    primer: string,
  ): Effect.Effect<{ thread: string; model: string }, T3Unreachable | T3Refused>;
  // drops the worktrees of the chat and the chats it started, keeping nothing: what it did
  release(thread: string): Effect.Effect<string, T3Unreachable | T3Refused | WorktreeNotRemoved>;
  limited: Effect.Effect<Limited[], T3Unreachable>; // the chats a usage limit stopped
  // why each stopped run needs no nudge
  settledRuns(runs: readonly string[]): Effect.Effect<Record<string, string>, T3Unreachable>;
  pending(thread: string): Effect.Effect<Pending[], T3Unreachable>;
  runStatus(run: string): Effect.Effect<string, T3Unreachable>;
  submitted(run: string): Effect.Effect<unknown, T3Unreachable>; // what a check run handed T3's submit tool
  compacted(thread: string): Effect.Effect<boolean, T3Unreachable>;
  model(thread: string): Effect.Effect<string, T3Unreachable>;
  mode(thread: string): Effect.Effect<string, T3Unreachable>;
  live: Effect.Effect<Activity, T3Unreachable>; // how busy its chats are, with its ids for links into T3's app
  watched(ask: WatchAsk): Effect.Effect<Watched, T3Unreachable>; // a hub ping poll's read
  busy: Effect.Effect<boolean, T3Unreachable>; // a run in progress
  inflight: Effect.Effect<[string, string][], T3Unreachable>; // [run, thread] of the runs without a finished status
  // per worktree path its chats' use; undefined before T3 has a database
  worktrees: Effect.Effect<Map<string, WorktreeUse> | undefined, T3Unreachable>;
  projects: Effect.Effect<Project[], T3Unreachable>;
  addProject(title: string, path: string): Effect.Effect<void, T3Unreachable | T3Refused>;
  // a chat in a project (made one first) on chatModel's pick: its thread; refused when T3 has no model to run it on
  startInProject(s: ProjectChat): Effect.Effect<string, T3Unreachable | T3Refused>;
  // a short notice that asks the agent to act: into the chat an earlier notice started while it is open, else the
  // owner's newest open chat, else a chat of its own in the agent's workspace
  notice(ask: NoticeAsk): Effect.Effect<NoticeSent, T3Unreachable | T3Refused>;
  // a companion's pass: its chats' snapshots by [thread, since] and the chats with an open run
  chats(chats: readonly [string, string][]): Effect.Effect<ChatsRead, T3Unreachable>;
  record(thread: string): Effect.Effect<Effect.Success<ReturnType<typeof chatRecord>>, T3Unreachable>;
  // where each chat stands in the owner's list (settled, pinned, snoozed, archived or deleted, newest run)
  chatStates(threads: readonly string[]): Effect.Effect<Record<string, ChatState>, T3Unreachable>;
  routing: Effect.Effect<Routing, T3Unreachable>; // its projects and newest chats, for routing a companion's chat
  restartServer: Effect.Effect<void, T3Refused>; // supervisord's restart of T3's server
  up: Effect.Effect<boolean>; // T3's server answers on its port
  selection: {
    default: () => Json | undefined; // T3's default model
  };
  // what each tier runs on, on the default's provider: from T3's settings, manifest and live listing (tiers.ts);
  // undefined when T3 reports no model
  tiers: Effect.Effect<Resolved | undefined>;
  // every provider instance's tiers with Token efficiency mode counted as on, for work that runs on each provider
  providers: Effect.Effect<Resolved[]>;
}

export class T3 extends Context.Service<T3, T3Client>()('agentlab/T3') {}

function reading<A>(
  where: Where,
  what: string,
  query: (db: Db) => Effect.Effect<A, T3DbError>,
): Effect.Effect<A, T3Unreachable> {
  return Effect.mapError(readT3(where.db, query), (e) => T3Unreachable.of(`read ${what}: ${e.message}`.slice(0, 300)));
}

// A read for code that can't wait (a companion's pass, a sync scan), by one of db/'s queries: its value
// now, or T3Unreachable thrown for the caller to log. Wide events are async, so these have none.
export function readNow<A>(where: Where, what: string, query: (db: Db) => Effect.Effect<A, T3DbError>): A {
  return Effect.runSync(reading(where, what, query));
}

function chatRuns(where: Where, thread: string): Effect.Effect<ChatRuns, T3Unreachable> {
  return Effect.map(
    reading(where, 'its runs', (db) => runsOf(db, thread)),
    (r) => ({ ...r, restarted: serverStarted(where.userdata) }),
  );
}

// The reads, wherever T3's userdata folder and database can be read.
export function reads(where: Where): T3Reads {
  const read = <A>(what: string, query: (db: Db) => Effect.Effect<A, T3DbError>) => reading(where, what, query);
  const restarted = Effect.sync(() => serverStarted(where.userdata));
  const runs = (thread: string) => chatRuns(where, thread);
  return {
    restarted,
    turn: (thread) =>
      op(
        'turn',
        { chat: thread },
        Effect.map(
          read('its turn', (db) => readTurn(db, thread)),
          (r) => turnOf(r, serverStarted(where.userdata)),
        ),
        'onError',
      ),
    runs: (thread) => op('runs', { chat: thread }, runs(thread), 'onError'),
    running: (thread) =>
      op(
        'running',
        { chat: thread },
        read('its runs', (db) => hasRunGoing(db, thread)),
        'onError',
      ),
    children: (thread) =>
      op(
        'children',
        { chat: thread },
        read('its children', (db) => childrenOf(db, thread)),
        'onError',
      ),
    marked: (thread, mark) =>
      op(
        'marked',
        { chat: thread },
        read('its marks', (db) => markedLineage(db, thread, mark)),
        'onError',
      ),
    activity: (thread) =>
      op(
        'activity',
        { chat: thread },
        read('its activity', (db) => lastActivity(db, thread)),
        'onError',
      ),
    landed: (keys) =>
      op(
        'landed',
        { keys: keys.length },
        Effect.map(
          read('its messages', (db) => landed(db, keys.map(cli.messageIdOf))),
          (ids) => new Set(keys.filter((k) => ids.has(cli.messageIdOf(k)))),
        ),
        'onError',
      ),
    settled: (thread, waitMs = SETTLE_WAIT_MS) => op('settled', { chat: thread }, settles(runs, thread, waitMs)),
    read: (what, query) => op('read', {}, read(what, query), 'onError'),
  };
}

// Reads the chat each second until T3 shows it and the chats it started with no run going, for up to waitMs.
function settles(
  runs: (thread: string) => Effect.Effect<ChatRuns, T3Unreachable>,
  thread: string,
  waitMs: number,
): Effect.Effect<void, T3Unreachable | NotSettled> {
  return Effect.gen(function* settles() {
    for (let waited = 0; ; waited += SECOND_MS) {
      const r = yield* runs(thread);
      if (!r.going.length) return;
      if (waited >= waitMs) {
        const going = r.going.map((g) => `${g.thread} (${g.status || 'unset'})`).join(', ');
        return yield* Effect.fail(NotSettled.of(`T3 still shows ${going} running after ${waitMs / SECOND_MS} s`));
      }
      yield* Effect.sleep(Duration.millis(SECOND_MS));
    }
  });
}

// T3 in the agent: its reads and its actions.
export function client(c: Config): T3Client {
  const r = reads(c);
  const read = <A>(what: string, query: (db: Db) => Effect.Effect<A, T3DbError>) => reading(c, what, query);
  // a read of a T3 that has no database yet (it never ran) answers `none`
  const ifDb = <A>(what: string, query: (db: Db) => Effect.Effect<A, T3DbError>, none: A) =>
    Effect.suspend(() => (existsSync(c.db) ? read(what, query) : Effect.succeed(none)));
  const call = <A>(label: string, work: () => Promise<A>): Effect.Effect<A, T3Unreachable | T3Refused> =>
    Effect.tryPromise({ try: work, catch: (e) => failure(label, e) });
  const threaded = (label: string, args: string[], text: string, fallback: string) =>
    Effect.flatMap(
      call(label, () => cli.thread(cli.inAgent(c), args, text)),
      (t) => (t.ok ? Effect.succeed(t) : Effect.fail(failure(label, cli.threadFailure(t, fallback)))),
    );
  const command = (label: string, cmd: Json) => cli.orchestrate(c, label, cmd);

  const tiersOf = Effect.suspend(() => tiers(c));

  const defaultBase = (project: string) =>
    Effect.promise(async () => {
      const got = await c.exec(['git', '-C', project, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
        timeoutMs: 30_000,
      });
      return got.code === 0 ? got.stdout.trim() || 'HEAD' : 'HEAD';
    });

  const startNew = (s: Start, prompt: string) =>
    Effect.gen(function* startNew() {
      // T3's own default model needs no tiers unless an effort is asked for
      const needsTiers = s.model && (s.model.kind === 'tier' || s.model.effort);
      const model = s.model ? { asked: s.model, resolved: needsTiers ? yield* tiersOf : undefined } : undefined;
      const tree = s.tree
        ? ['--worktree', s.tree.base || (yield* defaultBase(s.project)), '--branch', s.tree.branch]
        : [];
      const args = cli.startArgs({
        project: s.project,
        title: s.title,
        ...(model ? { model: modelArgs(model.resolved, model.asked) } : {}),
        tree,
        ...(s.wait ? { wait: true } : {}),
      });
      const t = yield* threaded('start a chat', args, prompt, 'T3 did not start it');
      const thread = str(t.out['threadId']);
      if (!thread) return yield* Effect.fail(T3Refused.of('start a chat: T3 did not start it'));
      return thread;
    });

  const start = (s: Start) =>
    Effect.gen(function* start() {
      if (!s.key) return yield* startNew(s, s.prompt);
      const marker = `(docket:${s.key.key})`;
      const since = s.key.since - 5 * SECOND_MS;
      const found = yield* read('its starts', (db) => startedWith(db, s.title.slice(0, 120), since, marker));
      return found || (yield* startNew(s, `${s.prompt}\n\n${marker}`));
    });

  const interrupt = (thread: string) =>
    command('stop a chat', { type: 'thread.stop', threadId: thread, reason: 'Stopped by agentlab' });

  const answer = (thread: string, text: string) =>
    Effect.gen(function* answer() {
      const replies = yield* cli.withTools(c, 'companion answer', 'answer a question', async (t3) => {
        const listed = await t3.call('t3_pending_request_list', { threadId: thread });
        const ids = isRecord(listed) && Array.isArray(listed['requestIds']) ? listed['requestIds'].map(str) : [];
        const out: { requestId: string; answers: Record<string, string> }[] = [];
        for (const requestId of ids) {
          const got = await t3.call('t3_pending_request_read', { threadId: thread, requestId });
          const questions = isRecord(got) && Array.isArray(got['questions']) ? got['questions'].filter(isRecord) : [];
          const answers: Record<string, string> = {};
          for (const q of questions) answers[str(q['id'])] = text;
          if (!questions.length) answers['0'] = text;
          out.push({ requestId, answers });
        }
        return out;
      });
      for (const reply of replies) {
        yield* command('companion answer', { type: 'runtime-request.respond', threadId: thread, ...reply });
      }
      return replies.length > 0;
    });

  const release = (thread: string) =>
    Effect.gen(function* release() {
      const trees = yield* ifDb(
        'its worktrees',
        (db) => Effect.map(chatWorktrees(db, thread), (found) => [...found.keys()]),
        [],
      );
      const there = trees.filter((w) => existsSync(w));
      if (!there.length) return 'no worktrees left';
      const done = yield* Effect.promise(() =>
        c.exec(['agent-worktree-remove'], {
          input: there.map((w) => `${w}\n`).join(''),
          env: { ...process.env, DISCARD: '1', DRY: '' },
          timeoutMs: 1_800_000,
        }),
      );
      if (done.code !== 0) {
        const error = done.stderr.trim().slice(-300) || done.stdout.trim().slice(-300) || `exit ${done.code}`;
        return yield* Effect.fail(WorktreeNotRemoved.of(`${there.join(', ')}: ${error}`));
      }
      return done.stdout.trim().split('\n').at(-1) || done.stderr.trim().slice(-300);
    });

  const ask = (thread: string, text: string, schema: Json) =>
    Effect.gen(function* ask() {
      const file = join(c.state, 'check-schema.json');
      mkdirSync(c.state, { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify(schema), { mode: 0o600 });
      const args = ['send', '--json', '--output-schema', file, thread, '-'];
      const t = yield* threaded('ask a check', args, text, 'T3 did not take it');
      const run = str(t.out['runId']);
      if (!run) return yield* Effect.fail(T3Refused.of('ask a check: T3 did not take it'));
      return run;
    });

  return {
    ...r,
    start: (s) => op('start', { project: s.project, ...(s.key ? { keys: 1 } : {}) }, start(s)),
    message: (thread, text, key) =>
      op(
        'message',
        { chat: thread, ...(key ? { keys: 1 } : {}) },
        key
          ? Effect.as(command('send a message', cli.dispatchOf(thread, key, text)), { delivery: '' })
          : Effect.map(threaded('send a message', cli.sendArgs(thread), text, 'T3 did not take it'), (t) => ({
              delivery: str(t.out['delivery']),
            })),
      ),
    nudge: (thread, text) =>
      op('nudge', { chat: thread }, Effect.asVoid(threaded('nudge', cli.sendArgs(thread), text, 'T3 did not take it'))),
    stop: (thread, waitMs = SETTLE_WAIT_MS) =>
      op(
        'stop',
        { chat: thread },
        Effect.andThen(
          interrupt(thread),
          settles((t) => chatRuns(c, t), thread, waitMs),
        ),
      ),
    interrupt: (thread) => op('interrupt', { chat: thread }, Effect.asVoid(interrupt(thread))),
    answer: (thread, text) => op('answer', { chat: thread }, answer(thread, text)),
    configure: (thread, selection) =>
      op(
        'configure',
        { chat: thread },
        Effect.asVoid(
          command('companion model', {
            type: 'thread.model-selection.set',
            threadId: thread,
            modelSelection: selection,
          }),
        ),
      ),
    archive: (thread) =>
      op(
        'archive',
        { chat: thread },
        Effect.asVoid(command('companion archive', { type: 'thread.archive', threadId: thread })),
      ),
    settle: (thread) =>
      op(
        'settle',
        { chat: thread },
        Effect.asVoid(command('watch check settle', { type: 'thread.settle', threadId: thread })),
      ),
    unsettle: (thread) =>
      op(
        'unsettle',
        { chat: thread },
        Effect.asVoid(command('companion unsettle', { type: 'thread.unsettle', threadId: thread, reason: 'user' })),
      ),
    setMode: (thread, mode) =>
      op(
        'mode',
        { chat: thread },
        Effect.asVoid(
          command('watch check mode', { type: 'thread.runtime-mode.set', threadId: thread, runtimeMode: mode }),
        ),
      ),
    respond: (thread, requestId, decision) =>
      op(
        'respond',
        { chat: thread },
        Effect.asVoid(
          command('watch check gate', { type: 'runtime-request.respond', threadId: thread, requestId, decision }),
        ),
      ),
    ask: (thread, text, schema) => op('ask', { chat: thread }, ask(thread, text, schema)),
    startCheck: (root, folder, title, primer) =>
      op(
        'start-check',
        { project: folder },
        Effect.gen(function* startCheck() {
          mkdirSync(root, { recursive: true });
          yield* Effect.ignore(addProject(cli.inAgent(c), 'Watch checks', root));
          const quick: Model = { kind: 'tier', tier: 'quick', effort: 'lowest' };
          const thread = yield* start({ project: folder, title, prompt: primer, model: quick, wait: true });
          yield* command('watch check mode', {
            type: 'thread.runtime-mode.set',
            threadId: thread,
            runtimeMode: APPROVAL_REQUIRED,
          });
          return { thread, model: modelId(yield* tiersOf, quick) };
        }),
      ),
    release: (thread) => op('release', { chat: thread }, release(thread)),
    // no database yet: no chats, so nothing a limit stopped and every run gone
    limited: op(
      'limited',
      {},
      ifDb('the limited chats', (db) => limited(db, Date.now()), []),
      'onError',
    ),
    settledRuns: (runs) =>
      op(
        'settled-runs',
        {},
        ifDb(
          'settled runs',
          (db) => settled(db, runs),
          Object.fromEntries(runs.map((run) => [run, SETTLED_BY.deleted])),
        ),
        'onError',
      ),
    pending: (thread) =>
      op(
        'pending',
        { chat: thread },
        read('its approvals', (db) => pendingOf(db, thread)),
        'onError',
      ),
    runStatus: (run) =>
      op(
        'run-status',
        { run },
        read('its run', (db) => runStatusOf(db, run)),
        'onError',
      ),
    submitted: (run) =>
      op(
        'submitted',
        { run },
        Effect.map(
          read('its answer', (db) => submittedBy(db, run)),
          (json) => {
            try {
              return typeof json === 'string' ? (JSON.parse(json) as unknown) : undefined;
            } catch {
              return undefined;
            }
          },
        ),
        'onError',
      ),
    compacted: (thread) =>
      op(
        'compacted',
        { chat: thread },
        read('its items', (db) => wasCompacted(db, thread)),
        'onError',
      ),
    model: (thread) =>
      op(
        'model',
        { chat: thread },
        read('its model', (db) => modelOf(db, thread)),
        'onError',
      ),
    mode: (thread) =>
      op(
        'mode-read',
        { chat: thread },
        read('its mode', (db) => modeOf(db, thread)),
        'onError',
      ),
    live: op(
      'live',
      {},
      Effect.map(
        ifDb('its chats', (db) => activity(db, checksRoot(c.state)), NO_CHATS),
        (chats) => ({
          environment: environmentId(c.userdata),
          ...chats,
        }),
      ),
      'onError',
    ),
    busy: op('busy', {}, ifDb('its runs', busy, false), 'onError'),
    inflight: op('inflight', {}, ifDb<[string, string][]>('its runs', inflight, []), 'onError'),
    worktrees: op(
      'worktrees',
      {},
      ifDb<Map<string, WorktreeUse> | undefined>('its worktrees', (db) => worktrees(db), undefined),
      'onError',
    ),
    projects: op('projects', {}, ifDb('its projects', projectsOf, []), 'onError'),
    addProject: (title, path) => addProject(cli.inAgent(c), title, path),
    startInProject: (s) => startInProject(cli.inAgent(c), c.userdata, s),
    notice: (ask) =>
      notice(
        cli.inAgent(c),
        {
          userdata: c.userdata,
          project: c.workspace,
          chats: {
            newest: ifDb('its newest chat', (db) => newestOwnerChat(db, checksRoot(c.state)), ''),
            open: (chat) => ifDb('its chat', (db) => isOpenChat(db, chat, checksRoot(c.state)), false),
          },
        },
        ask,
      ),
    chats: (chats) =>
      op(
        'chats',
        {},
        ifDb('its chats', (db) => readChats(db, chats, Date.now(), serverStarted(c.userdata)), {
          snapshots: {},
          open: [],
        }),
        'onError',
      ),
    record: (thread) =>
      op(
        'record',
        { chat: thread },
        read('its record', (db) => chatRecord(db, thread)),
        'onError',
      ),
    chatStates: (threads) =>
      op(
        'states',
        { keys: threads.length },
        ifDb('its chat states', (db) => chatStates(db, threads), {}),
        'onError',
      ),
    routing: op(
      'routing',
      {},
      ifDb('its projects', (db) => routing(db, ROUTING_CHATS), { projects: [], chats: [] }),
    ),
    restartServer: restart(c.exec, c.supervisor),
    up: up(c.url),
    watched: (ask) =>
      op(
        'watched',
        {},
        read('a ping poll', (db) => watch(db, ask, checksRoot(c.state))),
        'onError',
      ),
    selection: { default: () => defaultSelection(c.userdata) },
    tiers: tiersOf,
    providers: Effect.suspend(() => providerTiers(c)),
  };
}

export function layer(c: Config): Layer.Layer<T3> {
  return Layer.succeed(T3, client(c));
}
