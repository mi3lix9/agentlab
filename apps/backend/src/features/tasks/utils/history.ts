// What the companion did with a person lately, for the first prompt of their next task.
import { say } from '@agentlab/platform/chat/when';
import { noEmoji } from '@agentlab/platform/chat/text';
import { DAY_MS, epochMs } from '@agentlab/platform/utils/time';
import { now } from '@/core/utils/clock.ts';
import { config, slackForGithub } from './host.ts';
import { isReview } from './lines.ts';
import * as machine from './lifecycle.ts';
import { reviewOf, tasksSince } from './state.ts';

// What the companion did with this person in the last HISTORY_DAYS: their tasks, and reviews of pull requests they
// wrote or asked for (one line each, oldest first, at most 6).
export function historyWith(uid: string, at?: number): string[] {
  const since = (at || now()) - config.HISTORY_DAYS * DAY_MS;
  const rows: [number, string][] = [];
  for (const t of tasksSince(since)) {
    const started = epochMs(t.start);
    if (started < since) continue;
    const r = reviewOf(t);
    const outcome = machine.running(t) ? 'in progress' : machine.outcome(t).replaceAll('_', ' ') || 'ended';
    let what: string;
    if (isReview(t) && ((r.asked_by ?? []).includes(uid) || slackForGithub(r.author) === uid)) {
      what = `Reviewed ${r.id ?? ''} (${(r.title ?? '').slice(0, 60)}): ${outcome}`;
    } else if (!isReview(t) && machine.party(t).user === uid) {
      what = `Task "${(t.title || '').slice(0, 80)}": ${outcome}`;
    } else {
      continue;
    }
    rows.push([started, `- [${say(started, 'near')}] ${noEmoji(what).slice(0, 300)} · T3 chat ${t.thread}`]);
  }
  rows.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  return rows.slice(-6).map(([, line]) => line);
}
