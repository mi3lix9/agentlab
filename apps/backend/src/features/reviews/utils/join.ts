// Joining the batch: a requested review is added to it and its colleague kept posted on it; a queued review nobody asked for
// that is no longer wanted leaves it.
import { prUrl } from '@agentlab/core/pull-rules';
import { chat, note } from '@/features/channels/index.ts';
import type { Asker, Origin, ReviewEntry } from './shapes.ts';
import { askers, batch, queuedEntry } from './batch.ts';
import { progress, show } from './card.ts';
import { finish } from './finish.ts';
import { notices, save, state, taskOf } from './host.ts';
import { jobIdFor, onQueue, origins, reviewsQueue } from './queue.ts';
import type { Queued } from './read.ts';
import { keyOfEntry, record } from './record.ts';
import { tell } from './tell.ts';
import { addedMd, followHead, stillOn, titleOf } from './view.ts';

// A queued review no colleague asked for (a Docket hand-over's) that is no longer wanted: its job goes before it opens a
// chat, and the review ends stopped. False when there is none, or someone asked for it in chat.
export async function unqueue(prId: string, why: string): Promise<boolean> {
  const e = queuedEntry(prId);
  if (!e || askers(e).length) return false;
  return dropQueued(e, why, 'docket');
}

// A queued review's job goes before it opens a chat, and the review ends stopped (whoever follows it hears why; `by`
// stopped it, for the trace). False when its job is starting.
export async function dropQueued(e: ReviewEntry, why: string, by = 'system'): Promise<boolean> {
  if (onQueue() && e.job) {
    const job = await reviewsQueue().getJob(e.job);
    if (job && (await job.isActive())) return false; // it is starting: stopped once it runs
    await job?.remove();
  }
  await finish(e, 'stopped', why, '', null, by);
  save();
  return true;
}

// Keep a colleague posted on a review: an "On it" message whose status line follows it, then the result.
export async function follow(e: ReviewEntry, origin: Origin, by: string, isNew = true): Promise<void> {
  const ch = origin.channel;
  const thr = origin.thread_ts;
  const key = keyOfEntry(e);
  if (askers(e).some((a) => a.user === by)) {
    const [title, md] = stillOn(e);
    await tell(ch, thr, by, title, md, null, key);
    return;
  }
  const line = await progress(e);
  const { md } = followHead(e, isNew);
  const asker: Asker = {
    channel: ch,
    thread: thr,
    user: by,
    name: chat.name(by),
    ts: origin.trigger_ts,
    msg: null,
    md,
    shown: line,
  };
  e.for = [...askers(e), asker]; // before the post: a second ask meanwhile hears "Still on it"
  asker.msg = await tell(ch, thr, by, titleOf(e.id ?? ''), md, line, key);
  record(key, 'joined', `${chat.name(by)} follows the review`, {
    actor: chat.name(by),
    outcome: isNew ? 'asked for it' : 'asked for it again',
  });
  const t = taskOf(e.task ?? '');
  if (t) {
    t.review ??= {};
    const r = t.review;
    r.asked_by ??= [];
    if (!r.asked_by.includes(by)) r.asked_by.push(by);
  }
}

// Add a requested review to the batch (a new batch goes in the owner's asking thread, else the owner's DM); jobId: the
// job it is (else a new one's); `extra`: how it was asked (via, hand-over, the review it asks again).
export async function joinBatch(
  item: Queued,
  jobId: string | null = null,
  extra: Pick<ReviewEntry, 'via' | 'handover' | 'rereview_of'> = {},
): Promise<ReviewEntry> {
  const origin = item.origin;
  const by = origin?.by ?? null;
  let b = batch();
  if (!b) {
    const { channel, thread } =
      origin && !by
        ? { channel: origin.channel, thread: origin.thread_ts }
        : await notices.place(
            'review',
            null,
            origin?.channel ?? null,
            notices.about(origin?.channel ?? null, 'review', by, '', item.id),
          );
    b = { channel, thread, card: null, prs: [] };
    state.review_batch = b;
  }
  const e: ReviewEntry = {
    id: item.id,
    url: prUrl(item),
    title: (state.pulls ?? []).find((p) => p.id === item.id)?.title ?? '',
    state: 'requested',
    job: jobId ?? jobIdFor(item),
    ...extra,
  };
  if (!by || origin?.approved_by) e.by_owner = true;
  origins.set(e.job ?? '', origin);
  if (origin && !by) e.asked = { channel: origin.channel, ts: origin.trigger_ts }; // a colleague's 👀 goes with their follow
  (b.prs ??= []).push(e);
  if (origin && by) await follow(e, origin, by);
  await show();
  if (origin && !by && (origin.channel !== b.channel || origin.thread_ts !== b.thread) && b.card) {
    const link = chat.link(b.channel ?? '', b.card);
    const where = link ? `[the review batch](${link})` : 'the review batch';
    await note({
      channel: origin.channel,
      thread: origin.thread_ts,
      audience: 'thread',
      line: addedMd(e.id ?? '', where),
    });
  }
  return e;
}
