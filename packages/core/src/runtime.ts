// What the rest of agentlab asks of an agent's T3, answered by that agent's Accounts app on :8790, the only process that
// opens its T3: how busy its chats are and what a phone-ping poll reads (the hub), whether a turn runs and which
// worktrees its chats use (the host, agentctl), a notice that asks it to act, in an open chat or one of its own (the
// host's alerts), its projects and a chat started in one (agentctl), and T3's restart and health (the
// agent's updater). Every call carries the agent's Accounts key, like contracts' `accounts`. Times on this wire are
// epoch seconds (wire-time.ts: the agent and its readers hold ms); a watch mark is T3's own time text, compared as text.
import { z } from 'zod';
import { call, Done } from './rpc.ts';
import { fromWireSeconds, fromWireSecondsOrNull, wireSeconds, wireSecondsOrNull } from './wire-time.ts';

// A chat working or waiting on its owner right now: for the agent's owner alone.
export const RunningChat = z.object({
  thread: z.string(),
  title: z.string(),
  since: z.number(), // when its run was asked for
  waiting: z.boolean(), // asking a question or an approval
  background: z.boolean(), // started through T3's API, e.g. a companion's review
});
export type RunningChat = z.infer<typeof RunningChat>;

// A chat a usage limit paused, with nothing run in it since; a subagent's folds into its lead's.
export const PausedChat = z.object({
  thread: z.string(),
  title: z.string(),
  run: z.string(), // the stopped run
  stopped: z.number(),
  resets_at: z.number().nullable(), // null when nothing says
  background: z.boolean(),
});
export type PausedChat = z.infer<typeof PausedChat>;

export const SinceFailing = z.enum(['failed', 'working', 'recovered']);
export type SinceFailing = z.infer<typeof SinceFailing>;

// A chat whose newest run failed in the last hours (a usage limit's stop is no failure), in T3's own words: its error's
// message ('' when it has none) and its last message.
export const FailedChat = z.object({
  thread: z.string(),
  title: z.string(),
  at: z.number(),
  error: z.string(),
  said: z.string(),
  background: z.boolean(),
  since: SinceFailing, // what it did after: working again now, finished a run since, or nothing yet
});
export type FailedChat = z.infer<typeof FailedChat>;

// How busy the agent is, as counts and its owner's own chats (never what they say), with its ids for links into T3's
// app ('' each until T3 has them).
export const Activity = z.object({
  environment: z.string(), // T3's environment id
  newest: z.string(), // the owner's newest open chat (never a settled or archived one)
  chats: z.array(RunningChat), // newest first
  running: z.number().int(),
  background: z.number().int(),
  waiting: z.number().int(),
  done: z.number().int(), // finished in the last hours
  failed: z.number().int(),
  recovered: z.number().int(), // of the failed, those that finished a run since
  paused: z.array(PausedChat), // newest stop first
  failedChats: z.array(FailedChat), // newest failure first
});
export type Activity = z.infer<typeof Activity>;

// An activity's times between the agent's ms and the wire's seconds: running since, paused stopped and resets_at, failed at.
export const activityToWire = (a: Activity): Activity => ({
  ...a,
  chats: a.chats.map((c) => ({ ...c, since: wireSeconds(c.since) })),
  paused: a.paused.map((p) => ({ ...p, stopped: wireSeconds(p.stopped), resets_at: wireSecondsOrNull(p.resets_at) })),
  failedChats: a.failedChats.map((f) => ({ ...f, at: wireSeconds(f.at) })),
});

export const activityFromWire = (a: Activity): Activity => ({
  ...a,
  chats: a.chats.map((c) => ({ ...c, since: fromWireSeconds(c.since) })),
  paused: a.paused.map((p) => ({
    ...p,
    stopped: fromWireSeconds(p.stopped),
    resets_at: fromWireSecondsOrNull(p.resets_at),
  })),
  failedChats: a.failedChats.map((f) => ({ ...f, at: fromWireSeconds(f.at) })),
});

// How far a ping poll has read: the newest run end and the newest request it has seen.
export const WatchMark = z.object({ runs: z.string(), requests: z.string() });
export type WatchMark = z.infer<typeof WatchMark>;

// No mark yet: only where T3 is now (the hub starts from now, no backlog). jobs: the top-level chats it follows, each
// with its latest run, its project and when its first run was asked for.
export const WatchAsk = z.object({
  mark: WatchMark.nullable(),
  jobs: z.array(
    z.object({ tid: z.string(), rid: z.string(), projId: z.string().nullable(), start: z.string().nullable() }),
  ),
});
export type WatchAsk = z.infer<typeof WatchAsk>;

export const FinishedRun = z.object({
  rid: z.string(),
  tid: z.string(),
  status: z.string().nullable(),
  started: z.string().nullable(),
  done: z.string().nullable(),
  title: z.string().nullable(),
  worker: z.boolean(),
  projId: z.string().nullable(),
  proj: z.string().nullable(),
  limited: z.boolean(), // failed on a usage limit: paused, not failed (the agent's resumer continues it)
});
export type FinishedRun = z.infer<typeof FinishedRun>;

export const NewRequest = z.object({
  rqid: z.string(),
  tid: z.string(),
  kind: z.string().nullable(),
  created: z.string().nullable(),
  status: z.string().nullable(),
  title: z.string().nullable(),
  proj: z.string().nullable(),
});
export type NewRequest = z.infer<typeof NewRequest>;

export const WorkerRun = z.object({
  projectId: z.string(),
  requestedAt: z.string(),
  going: z.boolean(), // no end time, and not cancelled
});
export type WorkerRun = z.infer<typeof WorkerRun>;

// A question's or an approval's turn item, as T3 wrote it.
export const RequestItem = z.record(z.string(), z.unknown());
export type RequestItem = z.infer<typeof RequestItem>;

// What one phone-ping poll reads.
export const Watched = z.object({
  start: WatchMark.nullable(), // only when asked with no mark
  runs: z.array(FinishedRun), // ended after the mark, oldest first
  requests: z.array(NewRequest), // made after the mark, oldest first
  texts: z.record(z.string(), z.string()), // run -> its last assistant message (the jobs' and the runs', not workers')
  running: z.array(z.string()), // of those chats, the ones with a run going
  workers: z.array(WorkerRun), // in their projects since the oldest of them began
  items: z.record(z.string(), z.array(RequestItem)), // chat with a pending request -> its newest request turn items
});
export type Watched = z.infer<typeof Watched>;

// One worktree's chats: when the last finished (null while one is live), whether one runs or a usage limit paused it
// lately, how many are not archived or deleted, and when those last started or ended a run.
export const WorktreeUse = z.object({
  done: z.number().nullable(),
  running: z.boolean(),
  open: z.number().int(),
  last: z.number(),
});
export type WorktreeUse = z.infer<typeof WorktreeUse>;

export const worktreeUseToWire = (u: WorktreeUse): WorktreeUse => ({
  ...u,
  done: wireSecondsOrNull(u.done),
  last: wireSeconds(u.last),
});

// A T3 project's folder; a removed one stays listed (T3 keeps its row), so a project its person removed stays removed.
export const Project = z.object({ path: z.string(), deleted: z.boolean() });
export type Project = z.infer<typeof Project>;

// The Docket issue a chat works on (its run's), for the T3 fork's chip on the chat: its identifier and, when the agent
// still holds Docket's copy, its title ('' once Docket has it back).
export const ThreadIssue = z.object({ identifier: z.string(), title: z.string() });
export type ThreadIssue = z.infer<typeof ThreadIssue>;

export const runtime = {
  activity: call({ method: 'GET', path: '/api/t3/activity', input: z.object({}), output: Activity }),
  // which Docket issue a chat belongs to; none for a chat no run works in
  thread: call({
    method: 'GET',
    path: '/api/t3/thread',
    input: z.object({ thread: z.string().min(1).max(200) }),
    output: z.object({ issue: ThreadIssue.nullable() }),
  }),
  // whether a chat is a PR review's, or was started by one (the agent's review guard asks before it lets a write through)
  review: call({
    method: 'GET',
    path: '/api/t3/review',
    input: z.object({ thread: z.string().min(1).max(200) }),
    output: z.object({ review: z.boolean() }),
  }),
  // the review guard refused a tool call in a review chat: kept for the companion's trace of the review
  refused: call({
    method: 'POST',
    path: '/api/t3/review-refused',
    input: z.object({ thread: z.string().min(1).max(200), why: z.string().max(500) }),
    output: Done,
  }),
  watch: call({ method: 'POST', path: '/api/t3/watch', input: WatchAsk, output: Watched }),
  // whether a run is in progress (no T3 database yet: none)
  busy: call({ method: 'GET', path: '/api/t3/busy', input: z.object({}), output: z.object({ busy: z.boolean() }) }),
  // [run id, thread id] of every run without a finished status
  inflight: call({
    method: 'GET',
    path: '/api/t3/inflight',
    input: z.object({}),
    output: z.object({ runs: z.array(z.tuple([z.string(), z.string()])) }),
  }),
  // per worktree path (as the agent sees it) its chats' use; known false before T3 has a database
  worktrees: call({
    method: 'GET',
    path: '/api/t3/worktrees',
    input: z.object({}),
    output: z.object({ known: z.boolean(), trees: z.record(z.string(), WorktreeUse) }),
  }),
  // a short notice that asks the agent to act, never into a chat the owner settled or archived: into `chat` (the one an
  // earlier notice started) while that is open, else the owner's newest open chat, else a chat of its own titled `title`
  // in the agent's workspace. `own` is true when the chat is one the notice started: the caller keeps it for the next
  // notice of its kind.
  notice: call({
    method: 'POST',
    path: '/api/t3/notice',
    input: z.object({
      text: z.string().min(1).max(4000),
      title: z.string().min(1).max(120),
      chat: z.string(),
    }),
    output: z.object({ chat: z.string(), own: z.boolean() }),
  }),
  projects: call({
    method: 'GET',
    path: '/api/t3/projects',
    input: z.object({}),
    output: z.object({ projects: z.array(Project) }),
  }),
  // makes a folder a T3 project (already one is fine)
  addProject: call({
    method: 'POST',
    path: '/api/t3/projects/add',
    input: z.object({ title: z.string().min(1).max(120), path: z.string().min(1) }),
    output: Done,
  }),
  // a chat in a project (made one first), on T3's default model when its provider is on, else the best model of an
  // enabled provider: its thread; 409 when T3 has no model to run it on or refused it
  startChat: call({
    method: 'POST',
    path: '/api/t3/chats/start',
    input: z.object({
      project: z.string().min(1),
      projectTitle: z.string().min(1).max(120),
      title: z.string().min(1).max(120),
      prompt: z.string().min(1),
    }),
    output: z.object({ thread: z.string() }),
  }),
  // T3's server restarted (supervisord)
  restart: call({ method: 'POST', path: '/api/t3/restart', input: z.object({}), output: Done }),
  // T3's server answers on its port
  health: call({ method: 'GET', path: '/api/t3/health', input: z.object({}), output: z.object({ up: z.boolean() }) }),
} as const;
