// What state a task's T3 chat should be in: the chat-state rule over the task's conversation kind and phase. The same for
// every kind of conversation made of a task (a task, case, errand, vacation reply, team look, digest, hub ask).
import { useService } from '@/core/companion-runtime.ts';
import { wanted, type Tracked, type Want } from '@/features/chat-state/index.ts';
import { chat } from '@/features/channels/index.ts';
import { TasksService } from '@/features/tasks/service.ts';
import { conversations } from './host.ts';
import * as machine from './lifecycle.ts';
import { taskOf } from './state.ts';

// What the task `k` wants of its chat; undefined while it has no row (an errand's chat opens before its row is made), and
// for a task or case chat in a chat app where the owner turned "Settle each task chat" off: that chat is left alone.
export function chatWant(k: string): Want | undefined {
  const task = taskOf(k);
  if (!task) return undefined;
  const owner = chat.owner(task.channel);
  const kind = conversations.kindOfTask(task);
  if ((kind === 'task' || kind === 'case') && !chat.featureOn(chat.keyOf(task.channel), 'auto_settle'))
    return undefined;
  return wanted({
    record: 'task',
    kind,
    phase: task.phase ?? machine.phaseOf(task),
    waitsOnOwner: machine.waitingFor(task, owner).includes(owner),
  });
}

// Every task that has a chat, in memory or in the store: the chats the first run ties to their records.
export function chatsOfTasks(): Tracked[] {
  return useService(TasksService, (r) => r.chats).map((t) => ({
    thread: t.thread,
    owner: { type: t.kind === 'review' ? 'review' : 'task', key: t.id },
  }));
}
