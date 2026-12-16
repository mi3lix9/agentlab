// Where a watch's T3 chats are opened and put out of the owner's active list: the agent's own chats, whose records (the
// watch and its check rows) live in the agent's Accounts database, so the companion's chat-state manager does not reach
// them. The rule is the same one, written here once: a check chat is the agent's read-only worker, so it is settled the
// moment its answer is read (T3 unsettles it for the next check's message); a watch's own chat is settled once the
// watch is over. scripts/arch-check.ts lets only this file (and the mention and run effects) open or settle such a chat.
import type { Tier } from '@agentlab/core/models';
import type { WatchDeps } from './engine.ts';

// A new chat of the watch's own (its work: triage, a look into a claim, the fix), on a tier's model.
export function startWatchChat(d: WatchDeps, project: string, title: string, prompt: string, tier: Tier) {
  return d.chats.start(project, title, prompt, tier);
}

// A check chat whose turn is done, or that gives way to a fresh one.
export async function settleCheckChat(d: WatchDeps, thread: string): Promise<void> {
  await d.t3.settle(thread).catch(() => undefined);
}

// The chats of a watch that is over: its own chat (once no run of it is going) and its last check chat.
export async function settleOverWatch(
  d: WatchDeps,
  watchChat: string,
  lastCheckChat: string | undefined,
): Promise<void> {
  if (watchChat) await d.chats.settle(watchChat).catch(() => undefined);
  if (lastCheckChat) await settleCheckChat(d, lastCheckChat);
}
