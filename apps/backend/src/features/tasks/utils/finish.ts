// How a turn ends: its outcome from the agent's last words, who is told, what the owner stopped, and the message that
// waited behind it that goes next.
import { firstSentence, mins, noEmoji } from '@agentlab/platform/chat/text';
import { MINUTE_MS, SECOND_MS, epochMs, stamp } from '@agentlab/platform/utils/time';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { followUp } from './follow-up.ts';
import { COMP, cases, config, isOwner } from './host.ts';
import { later } from './later.ts';
import * as ledger from './ledger.ts';
import * as machine from './lifecycle.ts';
import { quiet } from './lines.ts';
import { askBox, closeAnswered, closeLine, reply, silentNote } from './progress.ts';
import { resetRetry } from './retry.ts';
import type { Outcome, Task } from './shapes.ts';
import { keyOf, reviewOf, save } from './state.ts';

export type TurnEndListener = (task: Task, outcome: Outcome, completed: boolean) => unknown;
const turnEndListeners: TurnEndListener[] = []; // as a turn ends: errands' (errands.ts)

export function onTurnEnd(fn: TurnEndListener): TurnEndListener {
  turnEndListeners.push(fn);
  return fn;
}

export type TurnEndHold = (task: Task) => Promise<boolean>;
const turnEndHolds: TurnEndHold[] = []; // true holds an ended turn's finish to a later pass: outbox.ts's deliveries

export function holdTurnEnd(fn: TurnEndHold): TurnEndHold {
  turnEndHolds.push(fn);
  return fn;
}

// A turn ended with `outcome`: every listener hears it (unguarded: a failure stops here).
export async function ended(task: Task, outcome: Outcome, completed: boolean): Promise<void> {
  for (const fn of turnEndListeners) await fn(task, outcome, completed);
}

// Does one of the holds keep the ended turn's finish to a later pass?
export async function held(task: Task): Promise<boolean> {
  for (const hold of turnEndHolds) if (await hold(task)) return true;
  return false;
}

// The turn is over: what the agent handed over has gone out already (the outbox), the line closes, the turn ends with an
// explicit outcome, and whatever waited for it goes next. Nothing the agent wrote last is posted. Exported for tests.
export async function finishTurn(task: Task, s: t3.Snapshot): Promise<void> {
  resetRetry(task);
  delete task.escalated;
  let final = task.latest || ''; // the hub's event only
  const took = s.last_done ? epochMs(s.last_done) - epochMs(task.burst_start) : 0;
  const tookLine = took >= MINUTE_MS ? mins(took) : '';
  const foot = [config.AGENT, task.route.project.split('/').at(-1) ?? '', tookLine].filter(Boolean).join(' · ');
  const status = s.last_status;
  const errand = machine.party(task).kind === 'errand';
  const declined = ledger.declined(task);
  let outcome: Outcome;
  let byPerson = false; // T3 shows a person stopped the turn
  if (status === 'failed') {
    outcome = 'failed';
    if (!quiet(task)) await reply(task, ':x: **That failed.**', foot, 'failed'); // a review's: features/reviews
  } else if (status === 'cancelled' || status === 'interrupted') {
    // restarting() has held a restart's cut: what reaches here was stopped (by its owner in T3)
    outcome = 'stopped';
    byPerson = true;
    if (!quiet(task)) await reply(task, ':black_square_for_stop: Stopped.', foot, 'stopped');
  } else if (errand && declined) {
    outcome = 'nothing_to_do';
    final = (declined.text ?? '').trim().slice(0, 200) || 'Nothing for me to do.';
    await closeLine(task, `nothing for me to do: ${final}`);
  } else if (s.asked.length) {
    outcome = 'asked';
    if (!machine.inT3(task)) await askBox(task, s.asked, foot);
  } else if (quiet(task)) {
    outcome = 'answered'; // answered in T3, or a review (features/reviews)
  } else if (ledger.handedOver(task, machine.audience(task))) {
    outcome = 'answered';
    await closeAnswered(task);
  } else {
    outcome = 'silent';
    final = (declined?.text ?? '').trim() || 'Nothing new to say.';
    await closeLine(task, 'done');
    if (!declined) {
      ledger.add(task, 'final', 'silent', { to: machine.finalGoesTo(task), text: final });
      await silentNote(task); // it did not say it had nothing to say
    }
  }
  await ended(task, outcome, status === 'completed');
  if (task.trigger_ts) {
    // a task with no thread in the chat app yet (a team look that had nothing to tell) has nothing to mark
    if (outcome === 'failed') await chat.react(task.channel, task.trigger_ts, 'eyes', true);
    else await chat.reactDone(task.channel, task.trigger_ts);
    await chat.turnEnded(task.channel, task.trigger_ts, '', outcome);
  }
  COMP.event(
    outcome === 'failed' ? 'failed' : 'finished',
    `${(task.title || '').slice(0, 80)}: ${outcome.replaceAll('_', ' ')}`,
    {
      task: keyOf(task),
      detail: firstSentence(noEmoji(final), 300),
      ok: outcome !== 'failed',
    },
  );
  Object.assign(task, { quiet_since: 0, last_status: '', last_status_at: 0, ended: stamp() });
  machine.endTurn(task, outcome, byPerson);
  nextInLine(task);
}

// The owner's Stop from the hub: the chat and its running helpers are stopped, and only once T3 shows them settled does
// the turn end as stopped (nothing nudges or retries it then); -> '' or why it is still running. `by`: someone else who
// stops it (a review's author), named where the owner would be ("you").
export async function stopByOwner(task: Task, by = ''): Promise<string> {
  if (!machine.running(task)) return '';
  const s = await t3.snapshot(task.thread, task.seen);
  const helpers = s.workers.filter(([, , busy]) => busy).map(([id]) => id);
  machine.stopSent(task);
  save();
  const res = await t3.stop(task.thread);
  if (!res.ok) {
    machine.stopCleared(task); // nothing was interrupted
    save();
    return `T3 refused the stop (${t3.replyText(res).slice(0, 200)})`;
  }
  for (const id of helpers) await t3.stop(id);
  if (!(await t3.settles(task.thread))) return `T3 still shows it running after ${t3.SETTLE_WAIT_MS / SECOND_MS} s`;
  if (!machine.running(task)) return ''; // its own pass ended it meanwhile
  machine.cancelPause(task, by ? `${by} stopped it` : 'you stopped it');
  await finishTurn(task, { ...(await t3.snapshot(task.thread, task.seen)), last_status: 'cancelled' });
  const r = reviewOf(task);
  const who = by || 'You';
  COMP.event('stopped', r.id ? `${who} stopped the review of ${r.id}` : `${who} stopped: ${task.title || ''}`, {
    task: keyOf(task),
  });
  return '';
}

// The oldest message that waited for the turn goes now: the owner's private word (cases.ask) or a follow-up.
export function nextInLine(task: Task): boolean {
  const waiting = cases.nextInLine(task);
  if (!waiting) return false;
  if (isOwner(waiting.by)) {
    later('queued ask', () => cases.ask(task, waiting.text, waiting.files, waiting.ts));
  } else {
    later('queued follow-up', () => followUp(task, waiting.text, waiting.files, waiting.ts, 'thread', waiting.by));
  }
  save();
  return true;
}
