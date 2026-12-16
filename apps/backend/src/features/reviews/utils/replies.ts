// A reply in a review's thread: which of the thread's reviews it is for, and how it reaches it.
import { chat } from '@/features/channels/index.ts';
import type { Json, Task } from '@/features/tasks/index.ts';
import { machine, reviewOf, tasks, tasksIn } from './host.ts';
import { LEADING_REF, PR_REF } from './read.ts';
import { tell } from './tell.ts';

// PR id -> newest review task posting into this thread.
export function here(channel: string, threadTs: string): Map<string, Task> {
  const found = new Map<string, Task>();
  for (const t of tasksIn(channel, threadTs)) {
    const r = reviewOf(t);
    if (!r.id) continue;
    const had = found.get(r.id);
    if (!had || t.start > had.start) found.set(r.id, t);
  }
  return found;
}

export function inThread(channel: string, threadTs: string): boolean {
  return here(channel, threadTs).size > 0;
}

// The review task a reply in this thread is for, 'which' when several could be, or null (not a review's). Several
// reviews of a batch share its thread: a reply naming a PR (#5922) goes to that review, else to the one waiting for an
// answer, else to the one running. others: the thread has an ordinary task, which takes the rest.
export function forReply(
  channel: string,
  threadTs: string,
  text: string,
  opts: { others?: boolean } = {},
): Task | 'which' | null {
  const found = [...here(channel, threadTs).values()];
  if (!found.length) return null;
  const numbers = new Set([...chat.ask(text).matchAll(PR_REF)].map((m) => Number(m[1] ?? m[2])));
  if (numbers.size) {
    const named = found.filter((t) => numbers.has(reviewOf(t).number ?? -1));
    return named.length === 1 ? (named[0] ?? null) : null;
  }
  const waiting = found.filter((t) => machine.asking(t) && (machine.running(t) || machine.outcome(t) === 'asked'));
  if (waiting.length === 1) return waiting[0] ?? null;
  if (opts.others) return null;
  const running = found.filter((t) => machine.running(t));
  if (running.length === 1 && !waiting.length) return running[0] ?? null;
  if (waiting.length || running.length) return 'which';
  return found.length === 1 ? (found[0] ?? null) : null;
}

// Pass a reply on to its review, without the leading PR reference that picked it.
export async function answer(task: Task, text: string, files: Json[] | null, ts: string): Promise<void> {
  const msg = chat.ask(text).replace(LEADING_REF, '').trim();
  await tasks.followUp(task, msg || text, files, ts, 'thread');
}

// Several reviews here could take that reply: say how to pick one.
export async function which(channel: string, threadTs: string, by: string | null): Promise<void> {
  const going = [...here(channel, threadTs).values()].filter((t) => machine.running(t) || machine.asking(t));
  const [first] = going;
  if (!first) return;
  const names = going.map((t) => `#${reviewOf(t).number}`).join(', ');
  await tell(
    channel,
    threadTs,
    by,
    'Which review is that for?',
    `:point_up: Several reviews are going here (${names}). Start your reply with the PR, like ` +
      `\`#${reviewOf(first).number} …\`, so it reaches the right one.`,
  );
}
