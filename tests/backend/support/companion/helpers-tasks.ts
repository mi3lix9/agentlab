// conftest.py's helpers the task and outbox suites use: the decisions and routing helpers wrote them already, so the
// lead merges one copy into the harness; this file only names them and adds the turn suites' own.
import { stamp } from '@agentlab/t3/db';
import { chat } from '#backend/src/features/channels/index.ts';
import { key, machine, state, type Outcome, type Task } from '#backend/src/features/tasks/index.ts';
import type { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { OWNER, ROUTE } from './harness.ts';

export { agentSends, errand, receipts, toAlex } from './helpers-decisions.ts';

export interface TaskOptions {
  running?: boolean;
  who?: string | null;
  kind?: 'owner' | 'colleague' | 'errand';
  case?: Task['case'];
  outcome?: Outcome;
  extra?: Partial<Task>;
}

// test_turns' task(): one in the middle of a turn (`running`), or after one that ended with `outcome`.
export function aTask(o: TaskOptions = {}): Task {
  const { running = true, who = null, kind = 'owner', outcome = 'answered', extra = {} } = o;
  const now = stamp();
  const t: Task = {
    thread: 'T1',
    title: 'Check the queue',
    route: { ...ROUTE },
    channel: 'C9',
    thread_ts: '9.1',
    outbox: 'x',
    trigger_ts: '9.1',
    line: { ch: 'C9', ts: 'ts9', since: 0 },
    start: now,
    burst_start: now,
    seen: '',
    step_from: '',
    asked: [],
    prs: [],
    workers_said: 0,
    last_status: '',
    last_status_at: 0,
    quiet_since: 0,
    options: {},
    party: { kind, user: who || OWNER },
    ...extra,
  };
  if (o.case) t.case = o.case;
  t.turn = {
    n: 1,
    by: kind === 'owner' ? 'owner' : 'colleague',
    state: running ? 'running' : 'ended',
    outcome: running ? '' : outcome,
    at: 0,
    ended: 0,
  };
  machine.restoreTask(t);
  state.tasks[key(t.channel, t.thread_ts)] = t;
  chat.heard(t.channel, t.thread_ts, t.thread_ts, t.party?.user ?? null); // the message that started it, as heard
  return t;
}

// t3.snapshot() for a chat whose last run ended as `status`, with `answer` its newest message.
export function snapshot(status: string | null, answer: string | null = null, extra: Partial<t3.Snapshot> = {}) {
  return (_tid: string, _since: string): Promise<t3.Snapshot> =>
    Promise.resolve({ ...aSnapshot(status, answer), ...extra });
}

// A chat's snapshot as the agent answers it: its last run ended as `status`, `answer` its newest message.
export function aSnapshot(status: string | null, answer: string | null = null): t3.Snapshot {
  return {
    running: false,
    started: false,
    last_status: status,
    last_done: stamp(),
    last_cut: null,
    requested: null,
    messages: answer ? [['m1', stamp(), answer]] : [],
    requests: [],
    asked: [],
    workers: [],
    prs: [],
    interrupted_at: null,
    interrupted_cut: null,
    typed: null,
    title: null,
    error: '',
    limit: [false, null],
    closed: '',
  };
}
