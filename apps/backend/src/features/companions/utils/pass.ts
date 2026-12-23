// The sensing pass: each time a followed chat changes (the agent says so; at least every IDLE_MS) each followed
// task's outbox and turn, reviews, polls, drafts and requests are looked at; what they decide to do runs as jobs. What
// changed is written when the work that changed it ends (flush.ts). And the periodic work that isn't the pass.
import { defineJob, handle } from '@agentlab/platform/queue';
import { DAY_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { z } from 'zod';
import { config, COMP, log } from '@/core/companion-config.ts';
import { chat, remotes as channels } from '@/features/channels/index.ts';
import { chatState } from '@/features/chat-state/index.ts';
import { mirror, requests, vacation } from '@/features/cases/index.ts';
import { outbox } from '@/features/outbox/index.ts';
import { drafts, polls } from '@/features/posts/index.ts';
import { handing as handovers, reviewing as reviews } from '@/features/reviews/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { guarded, jobs, machine, save, state, tasking as tasks } from '@/features/tasks/index.ts';
import { watchChat as watches } from '@/features/watches/index.ts';
import * as publish from './publish.ts';
import { retain } from './retention.ts';

const secs = (ms: number): string => (ms / SECOND_MS).toFixed(1);

let doing = ''; // the step of the pass under way

// What the pass is doing now ('' between passes).
export const stepNow = (): string => doing;

// One pass's clock: ms per step (the tasks' steps summed) and the slowest task, so a slow pass says where its
// time went.
export class Pass {
  readonly took = new Map<string, number>();
  tasks = 0;
  slowest: [string, number] = ['', 0];

  async step(name: string, fn: () => unknown, label = ''): Promise<number> {
    const began = performance.now();
    doing = label || name;
    // an agent away for a restart is no failure: the next pass tries again (t3.restarting says it once, at info)
    await guarded(label || name, fn);
    doing = '';
    const took = performance.now() - began;
    this.took.set(name, (this.took.get(name) ?? 0) + took);
    return took;
  }

  task(key: string, took: number): void {
    this.tasks += 1;
    if (took > this.slowest[1]) this.slowest = [key, took];
  }

  // The steps of a tenth of a second or more, slowest first.
  summary(): string {
    const [k, worst] = this.slowest;
    return [...this.took]
      .filter(([, t]) => t >= 100)
      .sort((a, b) => b[1] - a[1])
      .map(([n, t]) => `${n} ${secs(t)} s${n === 'tasks' ? ` (slowest ${k}: ${secs(worst)} s)` : ''}`)
      .join(', ');
  }
}

// The chats of the running followed tasks, as [thread, since].
export function runningChats(): [string, string][] {
  const now = Date.now();
  return Object.values(state.tasks)
    .filter((task) => tasks.followed(task, now) && task.thread && machine.running(task))
    .map((task): [string, string] => [task.thread, task.seen]);
}

// One pass: each followed task's outbox (before its turn) and turn, then reviews, polls, requests, drafts.
export async function pollOnce(): Promise<Pass> {
  const p = new Pass();
  const now = Date.now();
  const followed = Object.entries(state.tasks).filter(([, task]) => tasks.followed(task, now));
  // the running chats' reads, all at once by the agent: a slow disk never stalls the event loop
  await p.step('read', () => t3.prefetch(runningChats()));
  try {
    for (const [k, task] of followed) {
      let took = await p.step('tasks', () => outbox.tick(task), `outbox ${task.thread}`);
      took += await p.step('tasks', () => tasks.tick(task), `tick ${task.thread}`);
      took += await p.step('tasks', () => tasks.watchLine(task, now), `line ${task.thread}`);
      p.task(k, took);
      await new Promise((resolve) => setImmediate(resolve)); // Slack's socket and the chat apps' events get their turn
    }
  } finally {
    t3.forgetBatch();
  }
  await p.step('reviews', () => reviews.tick());
  await p.step('evidence', () => reviews.pruneTick());
  await p.step('polls', () => polls.tick());
  await p.step('requests', requests.pendingTick);
  await p.step('vacation', vacation.tick);
  await p.step('invites', requests.inviteTick);
  await p.step('drafts', () => drafts.tickDue());
  await p.step('policies', () => channels.tellPolicies());
  return p;
}

// Save the tasks and publish what the hub shows: what changed since the last write (state's and publish's own diffs).
export async function write(): Promise<void> {
  save();
  await publish.now();
}

// Passes, for as long as the companion runs: each waits for a change in a running chat (or IDLE_MS).
export async function poll(): Promise<never> {
  for (;;) {
    await t3.waitChange(runningChats(), config.IDLE_MS);
    const began = performance.now();
    const p = await pollOnce();
    const took = performance.now() - began;
    if (took > config.SLOW_POLL_MS) {
      // every answer waits for the pass that sees its turn end
      const n = Object.keys(state.tasks).length;
      log.info(`slow poll: ${secs(took)} s for ${p.tasks} of ${n} live tasks: ${p.summary()}`);
    }
  }
}

// The periodic work that isn't the pass: each a scheduler on the poll queue, so it runs while the companion is up and
// a run it missed while down runs once when it is back.
export const SCHEDULES = {
  // the hub's PR list never waits on GitHub
  pulls: {
    everyMs: reviews.PULLS_EVERY_MS,
    run: () => reviews.refreshPulls(),
    title: 'Refresh the PR list from GitHub',
  },
  mirrors: {
    everyMs: mirror.SWEEP_EVERY_MS,
    run: () => mirror.sweep(),
    title: "Catch chat changes the apps' events missed",
  },
  // a hand-over is rare and the agent waits minutes for it to be picked up: once a minute is soon enough
  handovers: { everyMs: MINUTE_MS, run: () => handovers.tick(), title: 'Pick up PRs Docket cards hand over' },
  // a missed event or a restart never leaves a finished chat active in T3
  chatState: { everyMs: 2 * MINUTE_MS, run: () => chatState.reconcile(), title: 'Fix chats left active' },
  // the owner's retention settings, once a day: history (the default keeps everything) and finished work's outbox files
  history: { everyMs: DAY_MS, run: () => retain(), title: 'Delete history and outbox files past their retention' },
  // a watch's hit or fix waits on the owner: soon, but the agent holds the notice until it is taken
  watches: { everyMs: watches.NOTICES_EVERY_MS, run: () => watches.tick(), title: "Post the agent's PR watch notices" },
} as const;
type Schedule = keyof typeof SCHEDULES;

const POLL_QUEUE = 'poll'; // the periodic schedulers

export const scheduled = defineJob({
  queue: POLL_QUEUE,
  name: 'scheduled',
  schema: z.object({ step: z.enum(Object.keys(SCHEDULES) as [Schedule, ...Schedule[]]) }),
  title: (d) => SCHEDULES[d.step].title,
  options: { attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 50 } }, // the next run is the retry
});

// The scheduled job's handler, once, when the companion starts.
export function register(): void {
  jobs.register(handle(scheduled, async ({ step }) => SCHEDULES[step].run()));
}

export async function schedule(): Promise<void> {
  const q = jobs.queue(POLL_QUEUE);
  for (const [step, s] of Object.entries(SCHEDULES)) {
    await q.upsertJobScheduler(
      `every-${step}`,
      { every: s.everyMs },
      { name: scheduled.name, data: { step }, opts: scheduled.options },
    );
  }
}

// Say on the hub what a chat app's setup lacks (Slack: scopes its manifest asks for): messages go unseen.
export async function checkSetup(): Promise<void> {
  if (!chat.KEYS.length) {
    log.info('not configured: no chat app is attached to this companion');
    COMP.event('failed', 'Not configured: no chat app is attached', { detail: 'attach one on the hub', ok: false });
  }
  for (const [problem, fix] of await chat.checkSetup()) COMP.event('failed', problem, { detail: fix, ok: false });
}
