// The outbox's job: one recorded item of an agent's send.json acted on (utils/outbox.ts runs it), on the outbox queue so
// a chat app that is down is retried, never skipped.
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';
import { ledger, store, type Item } from '@/features/tasks/index.ts';

export const OUTBOX_QUEUE = 'outbox'; // one item of an agent's send.json

export const DeliverData = z.object({ task: z.string(), item: z.string() });
export type DeliverData = z.output<typeof DeliverData>;

// What delivering each kind of the agent's item does, in words.
const DELIVER_WORDS: Record<Item['kind'], string> = {
  in: 'Take in a message',
  final: 'Post the final answer',
  message: 'Send a message',
  edit: 'Edit a sent message',
  approval: 'Ask for your approval',
  credential: 'Ask for a credential',
  poll_change: 'Change a poll',
  review: 'Start a PR review',
};

export const deliverJob = defineJob({
  queue: OUTBOX_QUEUE,
  name: 'deliver',
  schema: DeliverData,
  title: (d) => {
    const task = store.taskOf(d.task);
    const it = task ? ledger.get(task, d.item) : undefined;
    return `${DELIVER_WORDS[it?.kind ?? 'message']} from ${store.taskName(d.task)}`;
  },
  link: (d) => store.taskChat(d.task),
});

// The deliver job of a ledger item: queueing it again is a no-op (a job id holds no ':').
export const deliverId = (taskKey: string, item: string): string =>
  `deliver-${taskKey.replace(/[^\w.-]/g, '-')}-${item}`;
