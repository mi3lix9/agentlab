// A turn that waits instead of ending: an automatic "continue" after a transient failure, the usage limit's wait, the
// agent's expired sign-in, a review held over "Reviews at a time".
import { say } from '@agentlab/platform/chat/when';
import { DAY_MS, HOUR_MS, MINUTE_MS, SECOND_MS, stamp } from '@agentlab/platform/utils/time';
import { briefs } from '@/features/briefs/index.ts';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { moveRetry } from '@/features/tasks/machine.ts';
import { now } from '@/core/utils/clock.ts';
import { ended, finishTurn, nextInLine } from './finish.ts';
import { COMP, autoRetry, config, conversations, log } from './host.ts';
import * as machine from './lifecycle.ts';
import { isReview, postLine, quiet, setLine } from './lines.ts';
import { closeLine } from './progress.ts';
import { resetRetry, retryOf } from './retry.ts';
import type { Pause, Task } from './shapes.ts';
import { keyOf } from './state.ts';

// A failed run's error worth a "continue" (retryTransient). A usage limit can read alike: holdForLimit runs first.
const TRANSIENT = new RegExp(
  String.raw`at capacity|rate.?limit|too many requests|overloaded|temporarily unavailable|try again later` +
    String.raw`|\b(429|500|502|503|504|529)\b|timed? ?out|connection (reset|closed|error)`,
  'i',
);
export const RETRY_WAITS_MS = [30 * SECOND_MS, 90 * SECOND_MS, 180 * SECOND_MS]; // before each automatic "continue"
export const RETRY_GRACE_MS = 45 * SECOND_MS; // how long a sent "continue" gets to start a run

// Send "continue" after a transient failure, up to 3 times; true while a retry is pending.
export async function retryTransient(task: Task, s: t3.Snapshot, at: number): Promise<boolean> {
  const r = retryOf(task);
  if (r.state === 'sent') {
    if (at - r.at < RETRY_GRACE_MS) return true;
    r.state = moveRetry(r.state, { type: 'settle' });
  }
  if (r.state === 'waiting') {
    if (at < r.at) return true;
    if (!(await t3.send(task.thread, briefs.resume('continue'))).ok) {
      r.state = moveRetry(r.state, { type: 'cancel' });
      return false;
    }
    r.state = moveRetry(r.state, { type: 'send' });
    r.at = at;
    log.info('retry sent', task.thread, r.count);
    COMP.event('retry', `Model busy, said "continue" (${r.count}/${RETRY_WAITS_MS.length})`, {
      task: keyOf(task),
      detail: task.title || '',
    });
    return true;
  }
  if (!autoRetry() || s.last_status !== 'failed' || r.count >= RETRY_WAITS_MS.length || !TRANSIENT.test(s.error)) {
    return false;
  }
  r.count += 1;
  const n = r.count;
  const wait = RETRY_WAITS_MS[n - 1] ?? 0;
  r.state = moveRetry(r.state, { type: 'wait' });
  r.at = at + wait;
  const line = `:hourglass_flowing_sand: The model is busy, so I'll say "continue" in ${wait / SECOND_MS} s (${n}/${RETRY_WAITS_MS.length})`;
  if (task.line) await setLine(task, 'Retrying soon', line);
  else if (!quiet(task)) task.line = await postLine(conversations.progress(task), line);
  return true;
}

export const LIMIT_GRACE_MS = 15 * MINUTE_MS; // after the reset, the agent's resumer (the waits feature) gets this long
export const LIMIT_UNKNOWN_MS = 5 * HOUR_MS; // no reset time given: the 5-hour window at most

export const RESUMER_AFTER_MS = MINUTE_MS; // the agent's resumer says "continue" this long after the reset

export const LIMIT_TELL_EVERY_MS = 5 * MINUTE_MS; // a review the resumer never started: between two "continue"s from here
export const LIMIT_GIVE_UP_MS = DAY_MS; // how long past its reset a review's chat is waited for before the review ends failed

// When a limit wait is due to end: the reset, never before the wait began (a notice whose reset is already behind us
// reads as the wait's start), else the 5-hour window at most.
export function limitDue(p: Pause): number {
  return Math.max(p.resumes_at || p.at + LIMIT_UNKNOWN_MS, p.at);
}

// What a turn waiting out the usage limit says where it was asked: when the agent can answer again.
export function pausedLine(resumesAt: number | null): string {
  return `Out of usage until ${resumesAt ? say(resumesAt, 'near') : 'the limit resets'}; I'll answer then.`;
}

// The turn's line says what is happening, in words every chat app shows as they are (a WhatsApp call's status
// message too, which otherwise only says how long).
export async function sayLine(task: Task, words: string, emoji: string): Promise<void> {
  if (quiet(task)) return;
  const note = `${emoji} ${words}`;
  task.line ??= await postLine(conversations.progress(task), note);
  if (task.line) await chat.update(task.line.ch, task.line.ts, words, { note, aloud: words });
  Object.assign(task, { last_status: note, last_status_at: now() });
}

// Wait for T3 to resume the chat at the reset: no retries, no failure.
export async function pause(task: Task, resumesAt: number | null, run: string | null, at: number): Promise<void> {
  const first = !machine.paused(task);
  resetRetry(task);
  machine.pause(task, at, resumesAt, run);
  await sayLine(task, pausedLine(resumesAt), ':double_vertical_bar:');
  if (first) {
    log.info('paused for the usage limit', task.thread, resumesAt);
    COMP.event('paused', `Paused for the usage limit: ${(task.title || '').slice(0, 80)}`, {
      task: keyOf(task),
      detail: resumesAt ? `resumes at ${say(resumesAt, 'near')}` : 'resumes when the limit resets',
    });
  }
}

export function unpause(task: Task): void {
  const p = machine.paused(task);
  if (p) {
    Object.assign(task, { last_status: '', last_status_at: 0 });
    machine.unpause(task);
    if (p.why === 'slot') machine.stopCleared(task); // its stop was ours: a restart's cut counts again
    const after = {
      signin: 'resumed after sign-in',
      slot: 'resumed in a free slot',
      limit: 'resumed after the usage limit',
    };
    log.info(after[p.why], task.thread);
  }
}

// A failed run's error that says the agent's model login expired or was refused (holdForSignIn), as Claude and Codex
// word it through T3.
const SIGNIN = new RegExp(
  String.raw`could not authenticate|failed to authenticate|authentication.?failed|cannot be renewed` +
    String.raw`|(claude auth|codex) login|not logged in|invalid api key|oauth token (has )?expired`,
  'i',
);
export const SIGNIN_LIMIT_MS = 24 * HOUR_MS; // how long a turn waits for sign-in before it ends as failed after all
export const SIGNIN_TELL_EVERY_MS = MINUTE_MS; // between two "continue"s while the chat has not started again

// What a turn waiting for sign-in says where it was asked.
export function signinLine(task: Task): string {
  const who = machine.party(task).kind === 'owner' ? 'you' : chat.name(config.owner());
  return `Waiting for ${who} to sign in again; I'll carry on then.`;
}

export const SLOT_LINE = 'Waiting for a free review slot; the review carries on then.';

export function heldLine(task: Task): string {
  const p = machine.paused(task);
  if (p?.why === 'slot') return SLOT_LINE;
  return p?.why === 'signin' ? signinLine(task) : pausedLine(p?.resumes_at ?? null);
}

// The chat's last run failed because the agent's model login expired: the turn waits, not fails. It goes on when the
// agent's login is written again (a new sign-in), by a "continue" from here, or when the owner continues it in T3
// (a new run: the pass follows it as usual). True while it waits.
export async function holdForSignIn(task: Task, s: t3.Snapshot, at: number): Promise<boolean> {
  const p = machine.paused(task);
  if (p?.why === 'signin' && p.run === s.last_done) {
    // nothing ran since the sign-in failed
    if (at - p.at >= SIGNIN_LIMIT_MS) {
      machine.unpause(task);
      await finishTurn(task, s);
      return true;
    }
    if (at - (p.told ?? 0) < SIGNIN_TELL_EVERY_MS) return true;
    const changed = await t3.loginChangedAt();
    if (changed === null || changed <= p.at) return true;
    machine.pauseTold(task, at);
    const res = await t3.send(task.thread, briefs.resume('signin'));
    if (res.ok) log.info('signed in again, said continue', task.thread);
    else log.warn('signed in again, but T3 refused the continue:', task.thread, t3.replyText(res));
    COMP.event('retry', `Signed in again, said "continue": ${(task.title || '').slice(0, 80)}`, {
      task: keyOf(task),
      detail: res.ok ? 'the chat carries on' : `T3 refused it (${t3.replyText(res).slice(0, 200)}); I try again`,
      ok: res.ok,
    });
    return true;
  }
  if (s.last_status !== 'failed' || !SIGNIN.test(s.error)) {
    if (p?.why === 'signin') unpause(task); // a run since ended some other way
    return false;
  }
  resetRetry(task);
  machine.unpause(task); // a usage-limit pause before it is over: this one replaces it
  machine.pause(task, at, null, s.last_done, 'signin');
  await sayLine(task, signinLine(task), ':double_vertical_bar:');
  log.info('waiting for sign-in', task.thread);
  COMP.event('paused', `Waiting for sign-in: ${(task.title || '').slice(0, 80)}`, {
    task: keyOf(task),
    detail: "the agent's model login expired; it carries on once you sign in again",
  });
  return true;
}

export const CLOSED_EVERY_MS = MINUTE_MS; // between two looks at whether a usage-limit wait was cancelled or settled

// A turn nobody will carry on: the owner cancelled the chat's restart or settled it. It ends as stopped, and its line says
// cancelled (never paused with a resume time, never working). `what` is the activity's title; a new message reopens the chat.
export async function endClosed(task: Task, why: string, what: string): Promise<void> {
  resetRetry(task);
  machine.cancelPause(task, why);
  await closeLine(task, `cancelled: ${why}`);
  await ended(task, 'stopped', false);
  if (task.trigger_ts) await chat.turnEnded(task.channel, task.trigger_ts, '', 'stopped');
  COMP.event('stopped', `${what}: ${(task.title || '').slice(0, 80)}`, { task: keyOf(task), detail: why });
  log.info(what.toLowerCase(), task.thread, why);
  Object.assign(task, { quiet_since: 0, last_status: '', last_status_at: 0, ended: stamp() });
  machine.endTurn(task, 'stopped');
  nextInLine(task);
}

// The agent's resumer did not start a limited review's chat after the reset: say "continue" here, every
// LIMIT_TELL_EVERY_MS. If the run ends on the limit again, the wait starts anew with its new reset.
async function tellToGoOn(task: Task, p: Pause, at: number): Promise<void> {
  if (at - (p.told ?? 0) < LIMIT_TELL_EVERY_MS) return;
  machine.pauseTold(task, at);
  const res = await t3.send(task.thread, briefs.resume('limit'));
  if (res.ok) log.info('the usage limit reset, said continue', task.thread);
  else log.warn('the usage limit reset, but T3 refused the continue:', task.thread, t3.replyText(res));
  COMP.event('retry', `The limit reset, said "continue": ${(task.title || '').slice(0, 80)}`, {
    task: keyOf(task),
    detail: res.ok ? 'the chat carries on' : `T3 refused it (${t3.replyText(res).slice(0, 200)}); I try again`,
    ok: res.ok,
  });
}

// True while a usage-limited chat waits for the agent to start it again after the reset (its resumer says "continue";
// the companion only waits), or once that wait has been closed.
export async function holdForLimit(task: Task, s: t3.Snapshot, at: number): Promise<boolean> {
  const p = machine.paused(task);
  if (p?.why === 'limit' && p.run === s.last_done) {
    // nothing ran since the pause
    if (at - (p.checked ?? 0) >= CLOSED_EVERY_MS) {
      machine.pauseChecked(task, at);
      const closed = await t3.pauseClosed(task.thread);
      if (closed) {
        await endClosed(task, closed, 'Cancelled while paused for the usage limit');
        return true;
      }
    }
    const due = limitDue(p);
    if (at < due + LIMIT_GRACE_MS) return true;
    // a review is never over because the resumer is late (it would free its slot for a review that hits the limit
    // too): it is told to go on from here
    if (isReview(task) && at < due + LIMIT_GIVE_UP_MS) {
      await tellToGoOn(task, p, at);
      return true;
    }
    machine.unpause(task); // it was never started again: the turn ends as it stands
    await finishTurn(task, s);
    return true;
  }
  const [hit, resumesAt] = s.limit; // the agent judged it: T3's error item, else the chat's last words
  if (!hit) {
    unpause(task);
    return false;
  }
  await pause(task, resumesAt, s.last_done, at);
  return true;
}
