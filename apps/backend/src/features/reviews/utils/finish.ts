// How a review ends and how the batch follows its reviews there: each entry closed on the card and in the thread, the
// colleague who asked told, the one reminder to a chat that ended without handing the review over, reviews that run again
// after their batch ended, and the batch's wrap-up. What each message says is the review view's (view.ts).
import { prUrl } from '@agentlab/core/pull-rules';
import { stamp } from '@agentlab/platform/utils/time';
import { aimAt, chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import type { Outcome, Task } from '@/features/tasks/index.ts';
import type { Asker, ReviewBatch, ReviewEntry } from './shapes.ts';
import { reviewState, type ReviewState, type WaitWhy } from '@/features/reviews/review.machine.ts';
import {
  askerName,
  askers,
  batch,
  batchOf,
  endedBatches,
  entryOfTask,
  keepEnded,
  PAUSED_WHY,
  superseded,
  threadOf,
  verdictOf,
} from './batch.ts';
import { handOn, REPLACED, REPLACED_BY } from './replace.ts';
import { show, statusLine } from './card.ts';
import { COMP, keyOf, log, machine, prompts, reviewOf, save, send, state, taskOf, tasksIn } from './host.ts';
import { transition } from './lifecycle.ts';
import { tell, tellOwner } from './tell.ts';
import { now } from './lookup.ts';
import { tellAuthor, verdictFrom } from './posted.ts';
import { enqueueBatchEnd } from './queue.ts';
import { NUDGE } from './prompts.ts';
import { keyOfEntry, record } from './record.ts';
import { short } from './read.ts';
import {
  backOnIt,
  CANCELLED,
  cancelledMd,
  endedLine,
  finished,
  limitNotice,
  NO_COUNTS,
  resetOf,
  resultNotify,
  resultOf,
  SIGNIN_NOTICE,
  wrapUpOf,
} from './view.ts';

// Close a review's entry: edit the card, and reply in the batch thread unless the batch's done message will say it (a
// batch of one); thread: [channel, ts] of a review whose batch already ended; by: who or what ended it, for the trace. Its
// chat leaves the owner's list through chat-state (the move to the verdict tells it), once T3 shows it idle.
export async function finish(
  e: ReviewEntry,
  verdict: ReviewState,
  detail = '',
  link = '',
  thread: [string, string | null] | null = null,
  by = 'system',
): Promise<void> {
  if (!e.state) transition(e, 'reviewing', { note: 'run again from its thread' }); // a re-run from the thread after its batch ended: its own entry
  const replaced = verdict === 'stopped' && Boolean(e.replaced_by);
  if (replaced) [detail, by] = [REPLACED, REPLACED_BY];
  else delete e.replaced_by; // it ended on its own
  transition(e, verdict, { actor: by, note: detail, link: link || e.url, replaced });
  Object.assign(e, { detail, link: link || e.url, ended: now() });
  const t = taskOf(e.task ?? '');
  if (verdict !== 'asked' && t?.thread) {
    // its checkouts go now (a question keeps them)
    const res = await t3.release(t.thread);
    if (!res.ok) log.warn('worktree release failed:', e.id, t3.replyText(res));
  }
  if (replaced && t) t.closed = `Replaced: ${REPLACED}`;
  const next = replaced ? await handOn(e) : null;
  // the newer review may have ended already: those moved to it hear that end
  if (next && verdictOf(next.to)) {
    for (const a of next.moved) {
      a.told = next.to.state;
      await chat.react(a.channel, a.ts, 'eyes', true);
      await tellAsker(next.to, a);
    }
  }
  const asked = e.asked;
  delete e.asked;
  if (asked) await chat.react(asked.channel, asked.ts, 'eyes', true);
  for (const a of askers(e)) {
    await statusLine(e, a);
    if (verdict !== 'asked' && a.told !== verdict) {
      // a question to the owner isn't an end
      a.told = verdict;
      await chat.react(a.channel, a.ts, 'eyes', true);
      await tellAsker(e, a);
    }
  }
  const b = batchOf(e);
  let where = thread;
  if (where === null && b) {
    await show(b);
    // a live batch of one says it in its done message; an ended batch's wrap-up is already out
    if (standingOf(b).length > 1 || b !== batch()) where = [b.channel ?? '', threadOf(b)];
  }
  if (where && verdict !== 'asked' && !replaced) {
    // a question is its own message, and a replaced review's end is the newer one's to tell
    const [title, md, note] = endedLine(e, b ? standingOf(b) : []);
    await tell(where[0], where[1], null, title, md, note, keyOfEntry(e));
  }
  save();
}

// The batch's reviews that were not replaced by a newer one.
const standingOf = (b: ReviewBatch): ReviewEntry[] => (b.prs ?? []).filter((e) => !superseded(e));

// The colleague who asked hears how it ended, in their thread; what went wrong stays with the owner.
async function tellAsker(e: ReviewEntry, asker: Asker): Promise<void> {
  const [md, plain] = resultOf(e);
  await send({
    source: 'review',
    task: keyOfEntry(e),
    to: askerName(asker),
    title: `Review result for ${short(e.id ?? '')}`,
    text: plain,
    ...aimAt(asker.channel, asker.thread, 'asker', asker.user),
    notify: resultNotify(e),
    post: { md },
  });
  record(keyOfEntry(e), 'told', `Told ${askerName(asker)} how it ended`, {
    actor: 'system',
    outcome: plain.slice(0, 120),
  });
}

// [verdict, detail] of a review task that stopped without publishing; reminded: it was sent NUDGE once.
export function ended(t: Task | undefined, reminded = false): [ReviewState, string] {
  const outcome = t ? machine.outcome(t) : '';
  if (outcome === 'stopped') return ['stopped', t?.pause_closed ? `${CANCELLED}${t.pause_closed}` : ''];
  if (outcome === 'asked') return ['asked', 'It asked you a question in the thread.'];
  if (outcome === 'failed') return ['failed', 'The agent run failed.'];
  const how = reminded ? ', even after a reminder' : '';
  return ['failed', `It ended without posting a review${how}.`];
}

// Send the review's chat NUDGE and follow the turn it starts; false when T3 refused it.
async function nudge(t: Task): Promise<boolean> {
  const r = reviewOf(t);
  const res = await t3.send(t.thread, NUDGE.replaceAll('{box}', prompts.outbox(t.outbox)));
  if (!res.ok) {
    log.warn('review nudge failed:', r.id, t3.replyText(res));
    return false;
  }
  const at = stamp();
  machine.beginTurn(t, 'system', 'thread');
  Object.assign(t, { burst_start: at, step_from: at, quiet_since: 0, last_status: '', last_status_at: 0, line: null });
  t.ended = '';
  log.info('review nudged to post', r.id);
  COMP.event('retry', `Reminded the review of ${r.id} to post`, { task: keyOf(t), detail: t.title });
  return true;
}

// The entry's one reminder, for a turn that ended without a hand-over; true when it went out.
async function remind(e: ReviewEntry, t: Task): Promise<boolean> {
  if (e.nudged || ['stopped', 'asked', 'failed'].includes(machine.outcome(t)) || !(await nudge(t))) return false;
  e.nudged = true;
  save();
  return true;
}

// Whether the review's review.json is being posted (handed over, or publishing).
export const posting = (e: ReviewEntry): boolean => e.state === 'handed' || e.state === 'publishing';

// A review's turn that no live batch entry follows (run again from its thread after its batch ended) gets an entry of
// its own, which followReruns ends like a batch's.
export function rerunEnded(task: Task, _outcome: Outcome, _completed: boolean): void {
  const r = reviewOf(task);
  const k = keyOf(task);
  state.review_reruns ??= [];
  const reruns = state.review_reruns;
  const open = [batch(), ...endedBatches()].flatMap((b) => (b?.prs ?? []).filter((e) => !verdictOf(e)));
  const followed = new Set([...open, ...reruns].map((e) => e.task));
  if (r.id && !r.published && !followed.has(k)) {
    reruns.push({ id: r.id, url: r.url ?? '', title: r.title ?? '', task: k, state: 'reviewing' });
  }
}

export async function followReruns(): Promise<void> {
  const reruns = state.review_reruns ?? [];
  const each = [...reruns];
  for (const e of each) {
    const t = taskOf(e.task ?? '');
    if (t && (posting(e) || machine.running(t) || (await remind(e, t)))) continue;
    reruns.splice(reruns.indexOf(e), 1);
    if (t) await finish(e, ...ended(t, Boolean(e.nudged)), '', [t.channel, t.thread_ts]);
  }
}

// The followed re-run of task k, taken off the list (publish closes it).
export function rerunOf(k: string): ReviewEntry | null {
  const reruns = state.review_reruns ?? [];
  const e = reruns.find((x) => x.task === k);
  if (!e) return null;
  reruns.splice(reruns.indexOf(e), 1);
  return e;
}

// A review its batch had as stopped that went on and published its verdict anyway (publish set its counts, then
// refused the verdict): the verdict stands, and the card, the thread, who asked and the author hear it now.
async function finishPublished(e: ReviewEntry, t: Task): Promise<void> {
  const r = reviewOf(t);
  const verdict = verdictFrom(e.counts ?? NO_COUNTS);
  const asked = new Set(askers(e).map((a) => a.user));
  await finish(e, verdict, r.summary ?? '', r.url ?? '');
  await tellAuthor(r, verdict, r.url ?? '', asked);
  log.info('review verdict recorded after a stop:', e.id, verdict);
}

// Follow the batch's reviews to their end; once all are done, the batch's job says so.
export async function settle(): Promise<void> {
  const b = batch();
  if (!b) return;
  if (await followBatch(b)) await show(b);
  await tellPaused(b);
  if (batch() === b && finished(b)) await enqueueBatchEnd(b);
}

// The batch's thread hears once that its reviews wait for sign-in, and once that they wait out the usage limit.
async function tellPaused(b: ReviewBatch): Promise<void> {
  const prs = b.prs ?? [];
  const waits = (e: ReviewEntry, why: WaitWhy): boolean => e.state === 'waiting' && e.wait?.why === why;
  if (prs.some((e) => waits(e, 'sign_in')) && !b.signin_told) {
    b.signin_told = true;
    await tellOwner(b.channel ?? '', threadOf(b), ...SIGNIN_NOTICE);
    save();
  }
  const limited = prs.some((e) => waits(e, 'limit'));
  if (limited && !b.limit_told) {
    b.limit_told = true;
    const [title, md] = limitNotice(resetOf(prs));
    const sent = await tellOwner(b.channel ?? '', threadOf(b), title, md);
    if (sent) {
      b.limit_msg = sent.ts;
      b.limit_ch = sent.channel;
    }
    save();
  }
  // the owner cancelled the restart or settled the chat while it waited: the message says so, not a resume time
  const cancelled = prs.filter((e) => e.state === 'stopped' && e.detail?.startsWith(CANCELLED));
  if (b.limit_msg && !limited && cancelled.length) {
    await chat.update(b.limit_ch ?? b.channel ?? '', b.limit_msg, 'Cancelled', { md: cancelledMd(cancelled) });
    delete b.limit_msg;
    delete b.limit_ch;
    save();
  }
}

// A failed or stopped review whose chat runs again (the owner continued it in T3): the card shows it reviewing and its
// thread hears it is back on.
export async function reopen(b: ReviewBatch, e: ReviewEntry): Promise<void> {
  const was = reviewState(e.state);
  transition(e, 'reviewing', { actor: 'owner', note: 'the chat runs again in T3' });
  delete e.detail;
  delete e.link;
  delete e.ended;
  delete e.replaced_by;
  if (was === 'asked') return; // the owner answered its question: the run goes on as before
  const [repo = '', number = ''] = (e.id ?? '').split('#');
  const [title, md] = backOnIt(e, e.url || prUrl({ repo, number: Number(number) }));
  // the thread the review was asked in hears it is back on, like it heard the card and the verdict: a notice for the thread
  await tell(b.channel ?? '', threadOf(b), null, title, md, null, keyOfEntry(e));
  for (const a of askers(e)) await statusLine(e, a);
  log.info('review runs again:', e.id);
  COMP.event('started', `Back on the review of ${e.id}`, { task: e.task ?? '', detail: 'it runs again in T3' });
  save();
}

// Follow batch b's reviews: reopen the ones that run again, keep the running ones' states current, and end the ones
// whose chat stopped; true when the card changed.
async function followBatch(b: ReviewBatch): Promise<boolean> {
  let changed = false;
  for (const e of b.prs ?? []) {
    const t = taskOf(e.task ?? '');
    if ((e.state === 'asked' || e.state === 'failed' || e.state === 'stopped') && t && machine.running(t)) {
      await reopen(b, e);
      changed = true;
    }
    const stopped = e.state === 'stopped';
    if (stopped && e.counts && t && !machine.running(t) && machine.outcome(t) !== 'stopped') {
      await finishPublished(e, t); // its verdict reached GitHub, but the state machine used to refuse it here
      continue;
    }
    if (verdictOf(e) || !e.task || posting(e)) continue;
    if (t && machine.running(t)) {
      const paused = machine.paused(t);
      if (machine.asking(t)) changed = transition(e, 'waiting', { why: 'owner_answer' }) || changed;
      else if (paused) {
        const until = paused.resumes_at ?? 0; // when it resumes, for the card
        changed =
          transition(e, 'waiting', { why: PAUSED_WHY[paused.why] ?? 'other', ...(until ? { until } : {}) }) || changed;
      } else changed = transition(e, 'reviewing') || changed;
      continue;
    }
    if (t && (await remind(e, t))) continue;
    await finish(e, ...ended(t, Boolean(e.nudged)), '', null, stoppedBy(t));
  }
  return changed;
}

// Who stopped a review's chat, for the trace: the owner in agentlab, a person in T3, else nobody in particular.
const stoppedBy = (t: Task | undefined): string =>
  t?.stop_cause === 'agentlab' ? 'the owner' : t?.stop_cause === 'person' ? 'someone in T3' : 'system';

// A batch that ended before ended batches were kept, rebuilt from its review tasks (they share its card's thread and
// message), so a review continued in T3 still updates the card that said it failed; null for a review without one.
function recoverBatch(k: string, t: Task): ReviewBatch | null {
  const card = t.trigger_ts;
  if (!card || !t.thread_ts) return null;
  const tasks = tasksIn(t.channel, t.thread_ts)
    .filter((x) => reviewOf(x).id && x.trigger_ts === card)
    .map((x): [string, Task] => [keyOf(x), x]);
  if (!tasks.some(([key]) => key === k)) return null;
  const prs = tasks
    .sort(([, x], [, y]) => x.start.localeCompare(y.start))
    .map(([key, x]): ReviewEntry => {
      const r = reviewOf(x);
      const [verdict, detail] = r.published ? [verdictFrom(r.counts ?? NO_COUNTS), r.summary ?? ''] : ended(x);
      return { id: r.id, url: r.url, title: r.title, task: key, state: verdict, detail, link: r.url, ended: now() };
    });
  const b: ReviewBatch = { channel: t.channel, thread: t.thread_ts === card ? null : t.thread_ts, card, prs };
  keepEnded(b);
  log.info('rebuilt an ended review batch for', reviewOf(t).id);
  return b;
}

// Reviews of ended batches whose chat runs again: each reopens on its batch's card and is followed to its end like a
// live one (published as usual, the card edited, the result in the thread).
export async function followEnded(): Promise<void> {
  const live = new Set((batch()?.prs ?? []).map((e) => e.task));
  for (const [k, t] of Object.entries(state.tasks)) {
    if (!reviewOf(t).id || live.has(k) || !machine.running(t) || entryOfTask(k)) continue;
    if ((state.review_reruns ?? []).some((e) => e.task === k)) continue; // followed as a re-run from its thread
    recoverBatch(k, t);
  }
  for (const b of endedBatches()) {
    if (await followBatch(b)) await show(b);
    await tellPaused(b);
  }
}

// The batch's one notifying end: top level in the DM for the hub, in the asking thread for a chat.
export async function wrapUp(b: ReviewBatch): Promise<void> {
  const [title, md] = wrapUpOf(standingOf(b));
  await tell(b.channel ?? '', b.thread ?? null, null, title, md);
}
