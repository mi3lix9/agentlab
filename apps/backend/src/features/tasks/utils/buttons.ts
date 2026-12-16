// The owner's buttons: wrapped for chat.onAction (ownerOnly is the one gate every owner button passes), and a task
// card's taken off once decided.
import type { OnAction } from '@agentlab/platform/chat';
import { aimAt, chat, note } from '@/features/channels/index.ts';
import { conversations, isOwner, log } from './host.ts';
import type { Action, Item, Task } from './shapes.ts';
import { keyOf, taskIn, taskOf } from './state.ts';

// Only the owner's presses (from any of their apps) reach the handler; others are dropped.
export function ownerOnly(handler: OnAction): OnAction {
  return async (a: Action) => {
    if (isOwner(a.user)) await handler(a);
  };
}

// A task's button handler: owner only, the task resolved from the button's value (its key) or the pressed message's
// thread; it gets the task, its key and the pressed message's ts.
export function ownerAction(handler: (task: Task, k: string, card: string) => Promise<void> | void): OnAction {
  return ownerOnly(async (a) => {
    const task = taskOf(a.value) ?? taskIn(a.channel, a.ts);
    if (task) await handler(task, keyOf(task), a.ts);
  });
}

// Rewrite the owner's card without its buttons. When the app refuses, the card still shows its buttons: log it and tell
// the owner where they decide.
export async function updateCard(task: Task, it: Item, card: string, text: string, line: string): Promise<boolean> {
  const at = it.card;
  if (!at) return false;
  if (await chat.update(at.ch, card, text, { md: it.md ?? null, note: line, firstPiece: true })) return true;
  log.warn('could not update the card', keyOf(task), it.id, chat.lastError());
  const home = await conversations.aim(task, 'owner');
  const to = at.ch === home.channel ? home : aimAt(at.ch, null, 'owner');
  await note({
    ...to,
    line: `:warning: Couldn't update the card above, so its buttons are still there. ${line}`.slice(0, 300),
  });
  return false;
}
