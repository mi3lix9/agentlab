import { spyOn } from 'bun:test';
import { outbox } from '#backend/src/features/outbox/index.ts';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { settled, type Task } from '#backend/src/features/tasks/index.ts';

// T3 says who wrote last in the chat before anything is sent: the companion, unless the test has T3 answer itself.
export async function outboxTick(task: Task): Promise<void> {
  if ('mock' in t3.snapshot) return outbox.tick(task);
  const asked = spyOn(t3, 'snapshot').mockResolvedValue({ typed: null } as t3.Snapshot);
  try {
    await outbox.tick(task);
    await settled();
  } finally {
    asked.mockRestore();
  }
}
