// Runs the turn job: a message to T3 for a task, its start or a follow-up, one turn at a time per task.
import { handle } from '@agentlab/platform/queue';
import { stamp } from '@agentlab/platform/utils/time';
import { errorText } from '@agentlab/core/text-rules';
import { UnrecoverableError, type Job } from 'bullmq';
import { COMP, cases, config, conversations, log } from './host.ts';
import { chat, note, send } from '@/features/channels/index.ts';
import { chatState } from '@/features/chat-state/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { sideReply } from './follow-up.ts';
import { later } from './later.ts';
import * as machine from './lifecycle.ts';
import { postLine, publicThread, quiet, setLine, THINKING, toOf } from './lines.ts';
import * as jobs from './runner.ts';
import { resumeTurn, turnId, turnJob, type SendData, type StartData } from './turn-data.ts';
import type { Place, Task, TurnBy } from './shapes.ts';
import { keyOf, save, state, taskOf } from './state.ts';
import { pausedLine, sayLine } from './waits.ts';

function lastTry(job: Job): boolean {
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}

const serial = new Map<string, Promise<unknown>>();

// One turn at a time per task: each job of a task waits for the one before it here.
async function inTurn<R>(k: string, fn: () => Promise<R>): Promise<R> {
  const before = serial.get(k) ?? Promise.resolve();
  const mine = before.catch(() => undefined).then(fn);
  const tail = mine.catch(() => undefined);
  serial.set(k, tail);
  try {
    return await mine;
  } finally {
    if (serial.get(k) === tail) serial.delete(k);
  }
}

async function runStart(d: StartData, job: Job): Promise<void> {
  const task = taskOf(d.task);
  if (!task) return; // dropped meanwhile
  let tid = d.thread || task.thread;
  if (!tid) {
    const [id, err, limit] = await chatState.open(
      { type: 'task', key: d.task },
      d.project,
      d.title,
      d.message,
      job.id ?? turnId(d.task, task.trigger_ts),
      d.tier === 'standard' ? 'leafy' : 'default',
    );
    if (!id) {
      if (lastTry(job)) await startFailed(task, d, err);
      else if (limit !== undefined) await sayLine(task, pausedLine(limit), ':double_vertical_bar:');
      else if (task.line)
        await setLine(
          task,
          'Starting soon',
          `:hourglass_flowing_sand: ${config.AGENT} isn't answering yet (${err}); trying again`,
        );
      throw new Error(err);
    }
    tid = id;
    await job.updateData({ ...d, thread: tid });
  }
  task.thread = tid;
  save();
  if (job.attemptsMade && task.line && !quiet(task)) await setLine(task, 'thinking…', THINKING);
  const o = d.opening;
  if (o && !task.case) await cases.openCase(task, o.ask, o.where, o.card, o.before, o.files, o.reminder);
  save();
  log.info('started', d.task, tid, 'for', d.guest || 'owner', `on the ${d.tier} model`);
  COMP.event('started', d.title, {
    task: d.task,
    detail: `task from ${d.asker} in ` + (d.chan ? `#${d.chan}` : 'a DM'),
  });
}

// The chat never started: said in the thread, and no task is left behind (nothing to follow).
async function startFailed(task: Task, d: StartData, err: string): Promise<void> {
  await send({
    source: 'notice',
    to: toOf(task),
    task: d.task,
    title: `I couldn't start the chat in ${config.AGENT}`,
    ...(await conversations.aim(task, 'asker', { at: 'thread' })),
    post: { md: `:warning: I couldn't start the chat in ${config.AGENT}: ${err}` },
  });
  await chat.react(task.channel, task.trigger_ts, 'eyes', true);
  if (task.line) await chat.del(task.line.ch, task.line.ts);
  COMP.event('failed', `Could not start: ${d.title}`, { task: d.task, detail: err, ok: false });
  delete state.tasks[keyOf(task)];
  save();
}

async function runSend(d: SendData, job: Job): Promise<void> {
  const task = taskOf(d.task);
  if (!task) return;
  if (!d.sent) {
    let res: t3.Reply = { ok: false, error: '' };
    let behindQuestionBox = false;
    try {
      if (!task.thread) throw new Error('its chat has not started yet');
      if ((await t3.record(task.thread)).question) {
        res = await t3.answer(task.thread, d.text);
        if (!res.ok) {
          log.info('respond failed, sending instead:', res.error);
          behindQuestionBox = true;
        }
      }
      if (!res.ok) res = await t3.send(task.thread, d.text);
      if (!res.ok) throw new Error(t3.replyText(res) || 'T3 did not take it');
    } catch (error) {
      const why = errorText(error);
      const refused = !res.ok && res.refused === true;
      if (refused || lastTry(job)) {
        await chat.react(task.channel, d.ts, 'eyes', true);
        await send({
          source: 'notice',
          to: toOf(task),
          task: keyOf(task),
          title: refused ? 'The chat is gone' : "I couldn't pass that on",
          ...(await conversations.aim(task, 'asker', { at: 'thread', person: d.by })),
          post: {
            md: refused
              ? `:warning: I can't reach this conversation's chat in ${config.AGENT} any more (${why}). Start a new conversation with me and I'll open a fresh chat.`
              : `:warning: I couldn't pass that on: ${why}`,
          },
        });
      }
      throw refused ? new UnrecoverableError(why) : error;
    }
    d = { ...d, sent: true, delivery: res.delivery ?? '', behindQuestionBox };
    await job.updateData(d);
  }
  await afterSend(task, d);
}

jobs.register(
  handle(
    turnJob,
    (d, job, cancelled) => {
      // cancelled by the owner: the chat this turn started or spoke to stops
      cancelled.addEventListener('abort', () => {
        const thread = taskOf(d.task)?.thread;
        if (thread) void t3.stop(thread).catch(() => undefined);
      });
      return inTurn(d.task, () => (d.kind === 'start' ? runStart(d, job) : runSend(d, job)));
    },
    resumeTurn,
  ),
);

// T3 has the message: say so if it waits behind the running step, and the turn is this message's now.
async function afterSend(task: Task, d: SendData): Promise<void> {
  const queued = d.delivery === 'queued' && !d.check; // T3 can't steer for us: say so (a check's send-back is nobody's message)
  if (d.behindQuestionBox) {
    // T3 won't let the companion answer its question box: the message waits behind it
    // the chat's title is the owner's to read: where others read the thread, it goes to the owner's private thread
    const line =
      ":raised_hand: The agent is waiting on a question box in T3, and T3 won't let me answer it from here." +
      ` Answer it in the T3 app (chat "${(task.title || '').slice(0, 60)}"); the agent reads your message right after.`;
    const to =
      task.case && publicThread(task, d.place)
        ? await conversations.aim(task, 'owner')
        : await conversations.aim(task, 'asker', { at: d.place, person: d.by });
    await note({ ...to, line });
  } else if (queued && d.decision) {
    await note({
      ...(await conversations.aim(task, 'owner')),
      line: ':inbox_tray: The agent gets your decision when its current step ends',
    });
  } else if (queued && d.private) {
    // a plain receipt: what the agent is doing stays with the owner
    await note({
      ...(await conversations.aim(task, 'asker', { at: d.place, person: d.by })),
      line: ":inbox_tray: Got it. I'll read this as soon as I finish the step I'm on.",
    });
  } else if (queued) {
    const lead = ':inbox_tray: Queued: the agent reads this when its current step ends.';
    later('side reply', () => sideReply(task, 'What is it doing right now?', d.ts, d.place, lead, d.by));
  }
  const turnBy: TurnBy = d.decision ? 'decision' : d.other ? 'colleague' : 'owner';
  const turnPlace: Place = d.decision ? 'thread' : d.place; // a decision is answered where the work is
  const stamped = stamp();
  machine.setAsking(task, false); // this message answers any question it asked
  if (machine.running(task)) {
    machine.retakeTurn(task, turnBy, turnPlace, d.other ? d.by : '');
  } else {
    machine.beginTurn(task, turnBy, turnPlace, d.other ? d.by : '');
    Object.assign(task, { burst_start: stamped, step_from: stamped, ended: '' });
  }
  Object.assign(task, {
    trigger_ts: d.ts,
    seen_ts: d.ts,
    quiet_since: 0,
    options: {},
    last_status: '',
    last_status_at: 0,
  });
  const line = task.line;
  if (line && line.ch !== conversations.where(task)[0]) {
    // the turn moved: its progress follows it
    await setLine(task, 'Continued where the newer message was written', ':seedling: continued below a newer message');
    task.line = null;
  }
  if (!task.line && !quiet(task)) task.line = await postLine(conversations.progress(task), THINKING);
  save();
}
