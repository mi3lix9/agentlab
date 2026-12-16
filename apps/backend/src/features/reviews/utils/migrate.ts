// The first start after the Python companion: its queued reviews become review jobs, once.
import { z } from 'zod';
import { Origin } from './shapes.ts';
import { notStarted, run } from './batch.ts';
import { COMP } from './host.ts';
import { jobIdFor } from './queue.ts';
import type { Queued } from './read.ts';
import { carryOver, requeue } from './request.ts';

// --- the Python companion's queue ---------------------------------------------------------------------------------

const PythonQueued = z.object({
  id: z.string(),
  repo: z.string(),
  number: z.number().int(),
  origin: Origin.nullable().optional(),
});

// The first start after the Python companion: its review_queue row ([{id, repo, number, origin}], in order) becomes
// review jobs, joined to the open batch (an entry already there keeps its place); safe to run again. -> how many.
export async function migrateQueued(rows: unknown = COMP.storeAll()['review_queue']): Promise<number> {
  const queue: z.infer<typeof PythonQueued>[] = [];
  for (const row of Array.isArray(rows) ? (rows as unknown[]) : []) {
    const q = PythonQueued.safeParse(row);
    if (q.success) queue.push(q.data);
    else COMP.event('failed', 'A queued review could not be carried over', { detail: JSON.stringify(row), ok: false });
  }
  let n = 0;
  for (const q of queue) {
    const item: Queued = { id: q.id, repo: q.repo, number: q.number, origin: q.origin ?? null };
    await carryOver(item, jobIdFor(item, 'python'));
    n += 1;
  }
  const entries = [...run()];
  for (const e of entries) {
    // a queued entry the Python queue had lost: it gets its job too
    if (!notStarted(e) || e.job) continue;
    await requeue(e);
    n += 1;
  }
  if (rows !== undefined) COMP.storeDelete(['review_queue']);
  return n;
}
