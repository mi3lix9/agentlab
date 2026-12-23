// A running review whose PR was pushed to and asked for again: it is stopped as the owner's Stop does, and those who follow
// it follow the newer one.
import { errorText } from '@agentlab/platform/utils/text';
import { chat } from '@/features/channels/index.ts';
import type { Asker, ReviewEntry } from './shapes.ts';
import { askers, batch, endedBatches, PAUSED_WHY, run, verdictOf } from './batch.ts';
import { statusLine } from './card.ts';
import { replaceable, type RunningFact } from './gate.ts';
import { log, machine, reviewOf, save, taskOf, tasks } from './host.ts';
import { titleOf } from './view.ts';

export const REPLACED = 'newer commits were pushed, reviewing those instead';
export const REPLACED_BY = 'A newer push';

const REPLACED_NOTE = `${REPLACED.charAt(0).toUpperCase()}${REPLACED.slice(1)}.`;

// The running review of task k as the gate reads it, with its entry; null when the batch does not follow it.
export function runningReview(k: string): { entry: ReviewEntry; fact: RunningFact } | null {
  const entry = run().find((e) => e.task === k && !verdictOf(e));
  const task = taskOf(k);
  if (!entry || !task || !machine.running(task)) return null;
  const r = reviewOf(task);
  const paused = machine.paused(task);
  // the chat as it is now, ahead of the pass that writes it to the entry
  const why = machine.asking(task) ? 'owner_answer' : paused ? (PAUSED_WHY[paused.why] ?? 'other') : entry.wait?.why;
  const state = machine.asking(task) || paused ? 'waiting' : (entry.state ?? 'requested');
  const published = Boolean(r.published) && r.published === r.head;
  return { entry, fact: { state, ...(why ? { why } : {}), published } };
}

// Stop the entry `old`, its newer review already queued; a stop that does not happen leaves that one waiting behind it.
export async function stopReplaced(old: ReviewEntry): Promise<void> {
  const task = taskOf(old.task ?? '');
  const now = runningReview(old.task ?? '');
  let why = 'it is past replacing';
  if (task && now && replaceable(now.fact)) {
    try {
      why = await tasks.stopByOwner(task, REPLACED_BY);
    } catch (error) {
      why = errorText(error);
    }
  }
  if (!why) return;
  log.warn('older review not stopped, the newer one waits behind it:', old.id, why);
  // a stop that was sent but has not settled still ends it as replaced
  if (task?.stop_cause !== 'agentlab') delete old.replaced_by;
  save();
}

// Move what the replaced entry `old` owes onto the newer review; returns it and the colleagues moved (they have not heard
// of an end), or null when it is gone.
export async function handOn(old: ReviewEntry): Promise<{ to: ReviewEntry; moved: Asker[] } | null> {
  const all = [batch(), ...endedBatches()].flatMap((b) => b?.prs ?? []);
  const to = all.find((e) => e !== old && e.job === old.replaced_by);
  if (!to) return null;
  if (old.asked && !to.asked) {
    to.asked = old.asked;
    delete old.asked;
  }
  const moved: Asker[] = [];
  for (const a of askers(old)) {
    const md = `${a.md}\n${REPLACED_NOTE}`;
    const twin = askers(to).find((x) => x.user === a.user);
    if (twin) {
      // they asked again: their older status line says why it stops moving, and the newer one is theirs
      if (a.msg) await chat.update(a.channel, a.msg, titleOf(old.id ?? ''), { md });
      if (a.ts !== twin.ts) await chat.react(a.channel, a.ts, 'eyes', true);
      continue;
    }
    const carried: Asker = { ...a, md, shown: '' };
    to.for = [...askers(to), carried];
    moved.push(carried);
    await statusLine(to, carried);
  }
  delete old.for;
  return { to, moved };
}
