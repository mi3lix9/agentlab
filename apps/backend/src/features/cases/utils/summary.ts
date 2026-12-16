// A long case, summarized: once a case's thread passes SUMMARY_AT messages, the agent's quick model writes what was
// asked, what was done, where it stands and what waits on the owner, from the thread itself; every case also gets a
// title from its opening (rewritten with each summary). Both show on the hub's case and on the case head.
import type { LineRow } from '@agentlab/platform/companion';
import { chat } from '@/features/channels/index.ts';
import { config, log } from '@/core/companion-config.ts';
import { briefs } from '@/features/briefs/index.ts';
import { keyOf, later, machine, save, type Task } from '@/features/tasks/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { say } from '@agentlab/platform/chat/when';

export const SUMMARY_AT = 25;
export const SUMMARY_EVERY = 15;
export const MAX_CHARS = briefs.CASE_READS.summaryChars; // of transcript sent: the first message (the ask), then the newest that fit
export const TITLE_FROM = briefs.CASE_READS.titleFrom;

const writing = new Set<string>();
let one: Promise<unknown> = Promise.resolve(); // one quick-model call at a time: a backfill must not flood the agent

export function due(task: Task, count: number): boolean {
  const s = task.summary;
  return count >= SUMMARY_AT && (s === undefined || count - s.count >= SUMMARY_EVERY);
}

function said(r: LineRow): string {
  const d = r.data;
  const files = d.files.length ? ` (files: ${d.files.join(', ')})` : '';
  return `${d.who} (${say(r.at, 'stamp')}): ${d.text}${files}`;
}

// 'Name (time): words' per message, oldest first: the first one always, then the newest that fit MAX_CHARS.
export function transcript(lines: readonly LineRow[]): string[] {
  const all = [...lines]
    .sort((a, b) => a.at - b.at)
    .filter((r) => r.data.state !== 'deleted')
    .map(said);
  const first = all[0];
  if (first === undefined) return [];
  const kept: string[] = [];
  let room = MAX_CHARS - first.length;
  for (const line of all.slice(1).toReversed()) {
    if (line.length > room) break;
    kept.push(line);
    room -= line.length;
  }
  const skipped = all.length - 1 - kept.length;
  return [first, ...(skipped ? [`(${skipped} earlier messages left out)`] : []), ...kept.toReversed()];
}

// Write the case's title (once it has none) and its summary (when due) in the background, one per case at a time.
export function maybe(task: Task, lines: readonly LineRow[]): void {
  const summaryDue = due(task, lines.length);
  const titleDue = !task.headline && lines.length > 0;
  if (!summaryDue && !titleDue) return;
  const k = keyOf(task);
  if (writing.has(k)) return;
  writing.add(k);
  const said = transcript(lines);
  later('case summary', async () => {
    try {
      await write(task, said, lines.length, summaryDue);
    } finally {
      writing.delete(k);
    }
  });
}

async function askQuick(prompt: string): Promise<string> {
  const run = one.then(() => t3.triage(prompt));
  one = run.catch(() => undefined);
  const res = await run;
  if (!res.ok) log.warn('quick model refused:', res.error.slice(0, 300));
  return res.ok ? res.text.trim() : '';
}

async function write(task: Task, lines: string[], count: number, summaryDue: boolean): Promise<void> {
  let changed = false;
  const where = briefs.where(briefs.conversationOf(task.channel, task.thread_ts, { thread: true, msgs: [] }));
  if (summaryDue) {
    const text = await askQuick(
      briefs.caseSummary(chat.nameForAgent(chat.owner(task.channel)), config.NAME, where, lines),
    );
    if (text) {
      task.summary = { text: text.slice(0, 2000), count, at: Date.now() };
      changed = true;
    }
  }
  if (summaryDue || !task.headline) {
    const answer = await askQuick(briefs.caseTitle(where, lines.slice(0, TITLE_FROM)));
    const title = (answer.replace(/^["'. \n]+|["'. \n]+$/g, '').split('\n')[0] ?? '').slice(0, 90);
    if (title) {
      task.headline = title;
      changed = true;
    }
  }
  if (changed) {
    save();
    machine.shown(task);
  }
}
