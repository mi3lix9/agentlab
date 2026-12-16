// Nothing the agent writes at the end of a turn is posted, so a turn can end with the person never answered. The turn
// that ends having handed nothing over gets ONE follow-up in its T3 chat asking whether it meant to answer; the run that
// follow-up starts is the turn's end, and if that hands nothing over either, the turn ends silent. Whatever the provider.
import { join } from 'node:path';
import { stamp } from '@agentlab/platform/utils/time';
import { briefs } from '@/features/briefs/index.ts';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { pathExists } from '@/core/files.ts';
import { config, log } from './host.ts';
import * as ledger from './ledger.ts';
import * as machine from './lifecycle.ts';
import { quiet } from './lines.ts';
import type { Task } from './shapes.ts';
import { save } from './state.ts';

// Does the turn that just ended need its follow-up? Only a completed run in a chat that is answered through the outbox,
// that handed nothing over (not even for the owner's approval) and has not had its follow-up. A failed, stopped, cut or
// usage-limited run, a question box, an escalation, a review and a turn the owner typed in T3 never do.
export function needed(task: Task, s: t3.Snapshot): boolean {
  return (
    s.last_status === 'completed' &&
    !s.error &&
    !s.limit[0] &&
    !s.asked.length &&
    !task.escalated &&
    !quiet(task) &&
    !machine.nudgedAt(task) &&
    !ledger.handedOver(task, machine.audience(task)) &&
    !ledger.declined(task) &&
    !pathExists(join(config.FILES, 'outbox', task.outbox, 'send.json')) // written, not taken yet
  );
}

// Send the follow-up into the chat; false when T3 refused it (the turn then ends as it stands). Stamped first, so the
// run the follow-up starts is requested after the stamp.
export async function send(task: Task): Promise<boolean> {
  const waiting = machine.waitingFor(task, chat.owner(task.channel)).map((u) => chat.nameForAgent(u));
  machine.nudged(task, stamp());
  const res = await t3.send(task.thread, briefs.nudge(waiting.join(' and '), task.outbox));
  if (!res.ok) {
    if (machine.running(task)) machine.nudged(task, ''); // not sent: nothing waits for a run (unless it was stopped meanwhile)
    log.warn('follow-up for an answer not sent:', t3.replyText(res));
    return false;
  }
  task.quiet_since = 0;
  save();
  log.info('asked for an answer', task.thread);
  return true;
}
