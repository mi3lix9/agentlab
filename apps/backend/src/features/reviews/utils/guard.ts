// The review guard's refusals (the hook in the agent's review chats), recorded in the review's trace: the agent keeps the
// latest few of each chat and says them in the chat's snapshot, the companion records each once.
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { run } from './batch.ts';
import { reviewOf, save, taskOf } from './host.ts';
import { record } from './record.ts';

export async function recordRefusals(): Promise<void> {
  for (const e of run()) {
    const task = e.task ? taskOf(e.task) : undefined;
    if (!e.task || !task?.thread) continue;
    const r = reviewOf(task);
    let seen: Awaited<ReturnType<typeof t3.snapshot>>;
    try {
      seen = await t3.snapshot(task.thread, task.seen);
    } catch {
      continue; // the agent can't be read now: looked at again on the next pass
    }
    const fresh = (seen.refusals ?? []).filter(([at]) => at > (r.refused ?? 0));
    for (const [at, why] of fresh) {
      record(e.task, 'guard_refused', 'The review guard refused a call', {
        actor: 'review guard',
        outcome: why,
        ok: false,
        at,
        data: { at },
      });
    }
    if (fresh.length) {
      r.refused = Math.max(...fresh.map(([at]) => at));
      save();
    }
  }
}
