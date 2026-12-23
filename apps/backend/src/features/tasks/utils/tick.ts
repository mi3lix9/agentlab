// Following a task's turn: each pass looks at what T3 says of its chat and carries the turn on, posts what the agent
// asks and reaches, and ends the turn when the chat's run is over.
import { mins } from '@agentlab/platform/chat/text';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { MINUTE_MS, SECOND_MS, epochMs, stamp } from '@agentlab/platform/utils/time';
import { chat, note } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { now } from '@/core/utils/clock.ts';
import { FOLLOW_FOR_MS, followed } from './follow.ts';
import { finishTurn, held } from './finish.ts';
import { config, conversations, errands, log } from './host.ts';
import * as machine from './lifecycle.ts';
import * as nudge from './nudge.ts';
import { isReview, postLine, quiet, setLine, THINKING } from './lines.ts';
import { closeLine, howToAnswer, questionText, reply, workingLine } from './progress.ts';
import type { Json, Task } from './shapes.ts';
import { endClosed, heldLine, holdForLimit, holdForSignIn, retryTransient, sayLine, unpause } from './waits.ts';

export const LINE_STALE_MS = 5 * MINUTE_MS; // how long a turn's line may stand unchanged before the watchdog says what is going on

// The watchdog: a running turn's line unchanged for LINE_STALE_MS says what is actually happening (waiting out the
// usage limit, a chat not started yet, the agent down, or simply still working), so no line says "thinking…" forever.
export async function watchLine(task: Task, at: number): Promise<void> {
  const line = task.line;
  if (!line || quiet(task) || !machine.running(task) || machine.asking(task)) return; // a question says it all
  if (at - Math.max(line.since, task.last_status_at) < LINE_STALE_MS) return;
  const p = machine.paused(task);
  let said: [string, string];
  if (p) said = [heldLine(task), ':double_vertical_bar:'];
  else if (!task.thread)
    said = [`Waiting for ${config.AGENT} to start the chat; I keep trying.`, ':hourglass_flowing_sand:'];
  else if (!(await t3.agentUp())) {
    said = [`${config.AGENT} isn't answering right now; I'll carry on once it is back.`, ':hourglass_flowing_sand:'];
  } else if (task.last_status) {
    task.last_status_at = at; // the pass keeps this line current: nothing stale
    return;
  } else said = [`Still working on it (${mins(at - line.since)} so far).`, ':seedling:'];
  const [words, emoji] = said;
  if (`${emoji} ${words}` === task.last_status) {
    task.last_status_at = at;
    return;
  }
  await sayLine(task, words, emoji);
}

export { FOLLOW_FOR_MS, followed };

// Reactivate a finished task (under 3 days old) whose chat is running again.
async function resumeIfRunning(task: Task): Promise<boolean> {
  if (!task.thread || now() - epochMs(task.start) > FOLLOW_FOR_MS || !(await t3.hasOpenRun(task.thread))) return false;
  const stamped = stamp();
  machine.beginTurn(task, 't3', 't3'); // answered in T3 only (machine.inT3)
  Object.assign(task, {
    burst_start: stamped,
    step_from: stamped,
    quiet_since: 0,
    last_status: '',
    last_status_at: 0,
    line: null,
    ended: '',
  });
  log.info(`following a turn started outside ${chat.APP()}`, task.thread);
  await errands.replaceHeldReply(task, 'you told the agent something new in T3');
  return true;
}

export async function tick(task: Task): Promise<void> {
  if (!task.thread) return; // its chat is still starting (a turn job)
  if (!machine.running(task) && !(await resumeIfRunning(task))) return;
  const s = await t3.snapshot(task.thread, task.seen);
  const at = now();
  // closed in T3 with nothing running and a request nobody can answer: the turn ends here (a new message reopens the chat)
  if (s.closed && !s.running && !s.workers.some(([, , running]) => running) && s.requests.length) {
    await endClosed(task, s.closed, 'Stopped, its chat was closed in T3');
    return;
  }
  await syncTitle(task, s);
  await takenToT3(task, s);
  escalationBegun(task, s, at);
  machine.setAsking(task, Boolean(s.requests.length || s.asked.length));
  const newest = s.messages.at(-1);
  if (newest) {
    task.seen = newest[1] || task.seen;
    task.latest = newest[2] || task.latest || '';
  }
  await postQuestions(task, s);
  await postMilestones(task, s);
  if (s.requests.length) {
    task.quiet_since = 0;
    return;
  }
  if (s.running || s.workers.some(([, , r]) => r)) {
    task.quiet_since = 0;
    unpause(task);
    if (quiet(task)) return;
    task.line ??= await postLine(conversations.progress(task), THINKING);
    const line = workingLine(task, s, at);
    if (task.line && line !== task.last_status && at - task.last_status_at >= config.STATUS_EVERY_MS) {
      await setLine(task, 'thinking…', line);
      Object.assign(task, { last_status: line, last_status_at: at });
    }
    return;
  }
  if (machine.paused(task)?.why === 'slot') return; // held over "Reviews at a time": the reviews pass resumes it
  if (!task.quiet_since) task.quiet_since = at;
  if (task.workers_said && at - task.quiet_since < config.SETTLE_MS) return; // orchestrators may start more workers
  if (handingOn(task, s, at) || awaitingRun(machine.nudgedAt(task) || undefined, s, at)) return;
  if (await restarting(task, s, at)) return;
  if (await holdForSignIn(task, s, at)) return;
  if ((await holdForLimit(task, s, at)) || (await retryTransient(task, s, at))) return;
  if (await held(task)) return; // what the agent sent goes out before its last words
  if (nudge.needed(task, s)) {
    if (await nudge.send(task)) return; // its follow-up's run is the turn's end now
    if (!machine.running(task)) return; // stopped while the follow-up was on its way: the turn already ended
  }
  await finishTurn(task, s);
}

// The T3 chat was renamed (by the agent or in T3): its thread takes the new title. A review's thread is its batch's and a
// case's is the colleague's, so those keep theirs.
async function syncTitle(task: Task, s: t3.Snapshot): Promise<void> {
  const title = (s.title ?? '').trim();
  if (!title || title === task.title || isReview(task) || task.case) return;
  task.title = title;
  if (task.thread_ts) await chat.renameThread(task.channel, task.thread_ts, title);
}

const GO_ON = /^\W*(continue|go on|keep going|resume|retry|try again)\W*$/i;

// The owner wrote to the chat in T3 itself while a turn the companion started ran: from that message on the turn is
// theirs, answered in T3 and never in the chat app (machine.inT3), and its thinking line closes. A bare "continue"
// only carries the companion's turn on.
async function takenToT3(task: Task, s: t3.Snapshot): Promise<void> {
  const typed = s.typed;
  if (typed === null || !machine.running(task) || machine.inT3(task) || GO_ON.test(typed)) {
    return;
  }
  machine.retakeTurn(task, 't3', 't3');
  await closeLine(task, 'continued in T3');
  log.info('the owner took the turn over in T3', task.thread);
  await errands.replaceHeldReply(task, 'you told the agent something new in T3');
}

// What the owner typed in T3 when the chat's latest ask is theirs; null when the companion sent it, or when a bare
// "continue" only carries the companion's turn on. Read from T3 now, never from the turn's record: a turn typed in T3 can
// write its messages, and even end, before a pass has seen it, and the record then still holds the chat app's last turn.
export async function typedInT3(task: Task): Promise<string | null> {
  if (!task.thread) return null;
  const { typed } = await t3.snapshot(task.thread, '9999');
  if (typed === null || (machine.running(task) && !machine.inT3(task) && GO_ON.test(typed))) return null;
  return typed;
}

export const ESCALATE_GRACE_MS = 90 * SECOND_MS; // how long an escalated chat's next run gets to start before its turn ends as it stands

// The standard model handed the task on and the default model's run has yet to start: the turn is not over, and the
// standard model's last words are never its answer.
function handingOn(task: Task, s: t3.Snapshot, at: number): boolean {
  return awaitingRun(task.escalated, s, at);
}

// A message went into the chat at `since` (a stamp) and the run it asks for has yet to start: the turn is not over.
function awaitingRun(since: string | undefined, s: t3.Snapshot, at: number): boolean {
  const started = Boolean(since && s.requested && s.requested > since);
  return Boolean(since) && !started && at - epochMs(since) < ESCALATE_GRACE_MS;
}

// The default model's run began after the hand-over, or never did within the grace: its own end needs an answer like any
// turn's, so the hand-over is spent. When it began, what the standard model sent before does not stand for the default
// model's answer: the turn's baseline moves to when that run was requested.
function escalationBegun(task: Task, s: t3.Snapshot, at: number): void {
  if (!task.escalated) return;
  const begun = Boolean(s.requested && s.requested > task.escalated);
  if (begun || at - epochMs(task.escalated) >= ESCALATE_GRACE_MS) delete task.escalated;
  const { by, who } = machine.turn(task);
  if (begun && by && machine.running(task)) {
    machine.retakeTurn(task, by, machine.place(task), who, epochMs(s.requested ?? ''));
  }
}

// Post the agent's new questions with numbered options.
async function postQuestions(task: Task, s: t3.Snapshot): Promise<void> {
  for (const [rid, kind, item] of s.requests) {
    if (task.asked.includes(rid)) continue;
    task.asked.push(rid);
    if (machine.inT3(task)) continue; // asked in T3, answered there
    if (kind === 'user_input') {
      const [body, opts] = questionText(item);
      task.options = opts;
      await reply(task, body, howToAnswer(task, opts), 'asked you');
    } else {
      await reply(
        task,
        ':raised_hand: I need your approval for a step.',
        'Approve it in the T3 app.',
        'needs approval',
      );
    }
  }
}

// Post new workers and pull requests as short lines.
async function postMilestones(task: Task, s: t3.Snapshot): Promise<void> {
  if (quiet(task)) {
    task.workers_said = s.workers.length;
    return;
  }
  const to = conversations.progress(task); // for the person whose turn it is, where its thinking line is (asker)
  if (s.workers.length > task.workers_said) {
    const fresh = s.workers.map(([, t]) => t || 'a worker').slice(task.workers_said);
    await note({
      ...to,
      line: `:jigsaw: Splitting this up: ${fresh.slice(0, 6).join(', ')}${fresh.length > 6 ? '…' : ''}`,
    });
    task.workers_said = s.workers.length;
  }
  for (const pr of s.prs) {
    const url = str(pr['url']);
    if (url && !task.prs.includes(url)) {
      task.prs.push(url);
      const snap = (pr['snapshot'] ?? {}) as Json;
      const draft = snap['isDraft'] ? ' (draft)' : '';
      await note({
        ...to,
        line:
          `:link: Opened [PR #${str(pr['number'])}](${url})${draft}` + (snap['title'] ? `: ${str(snap['title'])}` : ''),
      });
    }
  }
}

export const CANCEL_GRACE_MS = 90 * SECOND_MS; // how long a cancelled run gets to be carried on (T3 restarted) before it counts stopped

// The agent is restarting or T3 has yet to resume what a restart cut off: nothing is over yet.
async function restarting(task: Task, s: t3.Snapshot, at: number): Promise<boolean> {
  if (!(await t3.agentUp())) {
    task.down_since ??= at;
    if (at - task.down_since < config.AGENT_DOWN_LIMIT_MS) return true;
  } else {
    delete task.down_since;
  }
  if (task.stop_cause) return false; // somebody's stop, not a restart's cut
  // a cut is a T3 restart's unless the agent judged it its owner's stop (`unsure`: a restart not yet written)
  if (s.last_status === 'cancelled' && at - epochMs(s.last_done) < CANCEL_GRACE_MS && s.last_cut !== 'owner') {
    return true; // T3 carries on soon
  }
  const cut = s.interrupted_at;
  if (!cut || s.interrupted_cut === 'owner') return false;
  // the lead ended well after the cut: T3 had its time to resume what was cut, and did not
  if (s.last_done && epochMs(s.last_done) - epochMs(cut) >= CANCEL_GRACE_MS) return false;
  return at - epochMs(cut) < config.RESUME_GRACE_MS;
}
