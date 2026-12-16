// Posting the batch's card and each colleague's status line, edited in place as its review moves; what they say is the
// review view's (view.ts).
import { chat } from '@/features/channels/index.ts';
import type { Asker, ReviewBatch, ReviewEntry } from './shapes.ts';
import { askers, batch, notStarted, run } from './batch.ts';
import { save, taskOf } from './host.ts';
import { tell } from './tell.ts';
import { jobState } from './queue.ts';
import { cardOf, statusNote, titleOf } from './view.ts';

// A colleague's live status line for a review (its job's state while it has not started).
export async function progress(e: ReviewEntry): Promise<string> {
  return statusNote(e, notStarted(e) && !e.wait ? await jobState(e) : null);
}

// Edit a colleague's status line when it changed; true if it did.
export async function statusLine(e: ReviewEntry, a: Asker): Promise<boolean> {
  const line = await progress(e);
  if (!a.msg || line === a.shown) return false;
  a.shown = line;
  await chat.update(a.channel, a.msg, titleOf(e.id ?? ''), { md: a.md, note: line });
  return true;
}

export async function keepPosted(): Promise<void> {
  for (const e of run()) {
    // who asked, on the task too (reviews started before it was recorded there)
    const t = taskOf(e.task ?? '');
    if (!t) continue;
    t.review ??= {};
    const r = t.review;
    r.asked_by ??= [];
    const mine = r.asked_by;
    for (const a of askers(e)) if (!mine.includes(a.user)) mine.push(a.user);
  }
  let changed = false;
  for (const e of run()) for (const a of askers(e)) if (await statusLine(e, a)) changed = true; // every line
  if (changed) save();
}

let showing: Promise<void> = Promise.resolve();

// Post the batch card, or edit it in place (edits don't notify); one at a time, so a card is posted once.
export async function show(of: ReviewBatch | null = batch()): Promise<void> {
  const next = showing.then(async () => {
    const b = of;
    if (!b?.prs?.length) return;
    const [text, md, note] = cardOf(b);
    if (b.card) await chat.update(b.channel ?? '', b.card, text, { md, note });
    else b.card = await tell(b.channel ?? '', b.thread ?? null, null, text, md, note);
  });
  showing = next.catch(() => {});
  await next;
}

// A batch whose card the chat app refused: post it again.
export async function tidy(): Promise<void> {
  const b = batch();
  if (b && !b.card) await show();
}
