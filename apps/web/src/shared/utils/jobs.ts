import type { HubJob } from '@agentlab/core/hub-system';
import type { JobAction, JobView } from '@agentlab/core/jobs';
import { ago, capitalize, clock, plural, reasonLine, timeOfDay } from './format';
import { HOUR_MS } from './time-units';

/** A time to come (ms): the clock within the next 20 hours, else with its weekday. */
export const when = (ms: number, now = Date.now()) => (ms - now < 20 * HOUR_MS ? timeOfDay(ms) : clock(ms));

/** The Jobs page's groups, in the order it shows them. */
export type JobGroup = 'running' | 'waiting' | 'delayed' | 'retrying' | 'failed' | 'done';

export const GROUPS: { key: JobGroup; title: string; icon: string }[] = [
  { key: 'running', title: 'Running', icon: 'play' },
  { key: 'waiting', title: 'Waiting', icon: 'clock' },
  { key: 'delayed', title: 'Delayed', icon: 'clock' },
  { key: 'retrying', title: 'Retrying', icon: 'refresh' },
  { key: 'failed', title: 'Failed', icon: 'alert' },
  { key: 'done', title: 'Done', icon: 'check' },
];

export const DONE_SHOWN = 20; // the most recent finished jobs the page keeps

export function groupOf(j: JobView): JobGroup {
  switch (j.state) {
    case 'active':
    case 'cancelling':
      return 'running';
    case 'waiting':
    case 'paused':
      return 'waiting';
    case 'delayed':
      return 'delayed';
    case 'retrying':
      return 'retrying';
    case 'failed':
      return 'failed';
    case 'completed':
    case 'cancelled':
      return 'done';
  }
}

/** What the viewer may do to a job of theirs, the likeliest first (as its queue sends it); nothing for another person's. */
export function actionsFor(j: HubJob): JobAction[] {
  return j.owned ? (j.actions ?? []) : [];
}

export const ACTION_LOOK: Record<JobAction, { label: string; icon: string }> = {
  cancel: { label: 'Cancel', icon: 'x' },
  pause: { label: 'Pause', icon: 'pause' },
  resume: { label: 'Resume', icon: 'play' },
  'run-now': { label: 'Run now', icon: 'next' },
  retry: { label: 'Retry', icon: 'refresh' },
  dismiss: { label: 'Dismiss', icon: 'trash' },
};

/** Where the job is and why, in a line: "Waiting for the usage limit · until 2:30 PM". Times in ms. */
/** The state in a word or two, for the job sheet's State value: "Failed", "Retrying"; stateWords says the rest. */
export function stateLabel(j: JobView): string {
  const labels: Record<JobView['state'], string> = {
    active: 'Running',
    cancelling: 'Cancelling',
    waiting: 'Waiting',
    paused: 'Paused',
    delayed: 'Waiting',
    retrying: 'Retrying',
    failed: 'Failed',
    cancelled: 'Cancelled',
    completed: 'Done',
  };
  return labels[j.state];
}

export function stateWords(j: JobView, now = Date.now()): string {
  const at = (ms: number) => when(ms, now);
  switch (j.state) {
    case 'active':
      // when it started is in its timeline
      return 'Running';
    case 'cancelling':
      return `Cancelling: ${j.why ?? 'cancelled'} · its worker is stopping it`;
    case 'waiting':
      return 'Waiting its turn';
    case 'paused':
      return j.why ? capitalize(j.why) : 'Paused';
    case 'delayed':
      if (j.why) return `Waiting for ${j.why}${j.nextTryAt ? ` · until ${at(j.nextTryAt)}` : ''}`;
      return 'Set to start later';
    case 'retrying':
      return `Try ${j.attempt + 1} of ${j.attempts}${j.nextTryAt ? ` at ${at(j.nextTryAt)}` : ''}${j.failedReason ? ` · last: ${reasonLine(j.failedReason)}` : ''}`;
    case 'failed':
      return reasonLine(j.failedReason ?? '') || `Failed after ${plural(j.attempt, 'try', 'tries')}`;
    case 'cancelled':
      return reasonLine(j.failedReason ?? '') || 'Cancelled';
    case 'completed':
      return 'Done';
  }
}

/** A job that ran out of tries, from its title: "Couldn’t start admin’s work". */
export function couldNot(j: Pick<JobView, 'title'>): string {
  return `Couldn’t ${j.title.charAt(0).toLowerCase()}${j.title.slice(1)}`;
}

/** A time on a job (ms): the clock on the day it is, else with its weekday; in the viewer's own time. */
export function clockAt(ms: number, now = Date.now()): string {
  const sameDay = new Date(ms).toDateString() === new Date(now).toDateString();
  return sameDay ? timeOfDay(ms) : clock(ms);
}

/** When it was queued, then when it starts, started or ended: "queued 2:41 PM · starts 3:03 PM". */
export function timeline(j: JobView, now = Date.now()): string {
  const t = (ms: number) => clockAt(ms, now);
  const queued = `queued ${t(j.createdAt)}`;
  switch (j.state) {
    case 'delayed':
      // a wait's end is in its state words already
      return j.nextTryAt && !j.why ? `${queued} · starts ${t(j.nextTryAt)}` : queued;
    case 'retrying':
      return j.nextTryAt ? `${queued} · next try ${t(j.nextTryAt)}` : queued;
    case 'active':
    case 'cancelling':
      return j.startedAt ? `${queued} · started ${t(j.startedAt)}` : queued;
    case 'failed':
    case 'cancelled':
    case 'completed':
      return j.finishedAt ? `${queued} · ended ${t(j.finishedAt)}` : queued;
    case 'waiting':
    case 'paused':
      return queued;
  }
}

/** A schedule's last run, in a phrase: "last ran 3 min ago", "last run failed 2 h ago: GitHub said no". */
export function lastRun(last: { at: number; ok: boolean; reason: string | null } | null | undefined, now = Date.now()) {
  if (!last) return 'not run yet';
  const when = ago(last.at, now);
  return last.ok ? `last ran ${when}` : `last run failed ${when}${last.reason ? `: ${reasonLine(last.reason)}` : ''}`;
}

/** When the row's time is: finished, else started, else made (ms). */
export const jobTime = (j: JobView) => j.finishedAt ?? j.startedAt ?? j.createdAt;

export interface JobFilter {
  where: string; // a source key, '' for all
  kind: string; // a job name, '' for all
  group: JobGroup | '';
}

export function filtered(jobs: HubJob[], f: JobFilter): HubJob[] {
  return jobs.filter(
    (j) => (!f.where || j.source === f.where) && (!f.kind || j.name === f.kind) && (!f.group || groupOf(j) === f.group),
  );
}

/** The jobs by group, in the page's order: running and waiting oldest first (next up on top), the rest newest first,
 * and only the recent finished ones. */
export function grouped(jobs: HubJob[]): [JobGroup, HubJob[]][] {
  const out: [JobGroup, HubJob[]][] = [];
  for (const g of GROUPS) {
    const of = jobs.filter((j) => groupOf(j) === g.key);
    if (!of.length) continue;
    const oldestFirst = g.key === 'running' || g.key === 'waiting';
    const sorted = [...of].toSorted((a, b) => (oldestFirst ? jobTime(a) - jobTime(b) : jobTime(b) - jobTime(a)));
    out.push([g.key, g.key === 'done' ? sorted.slice(0, DONE_SHOWN) : sorted]);
  }
  return out;
}

/** A job's address on the page (its detail sheet opens from it). */
export const jobKey = (j: { source: string; queue: string; id: string }) => `${j.source}|${j.queue}|${j.id}`;

export function parseJobKey(key: string | null): { source: string; queue: string; id: string } | null {
  const [source, queue, ...id] = (key ?? '').split('|');
  return source && queue && id.length ? { source, queue, id: id.join('|') } : null;
}

/** How a schedule repeats, in words. */
export function repeats(s: { pattern: string | null; every: number | null }): string {
  if (s.every) {
    const min = Math.round(s.every / 60_000);
    return min >= 60 && min % 60 === 0 ? `Every ${plural(min / 60, 'hour')}` : `Every ${plural(min, 'minute')}`;
  }
  return s.pattern ? cronWords(s.pattern) : 'By hand';
}

// the cron patterns agentlab uses, said plainly; anything else as written
function cronWords(pattern: string): string {
  const [m, h, dom, mon, dow] = pattern.split(/\s+/);
  const time = (hh: string, mm: string) => timeOfDay(new Date(2000, 0, 1, Number(hh), Number(mm)).getTime());
  const plain = dom === '*' && mon === '*' && dow === '*';
  if (plain && m && /^\d+$/.test(m) && h && /^\d+(,\d+)*$/.test(h)) {
    return `Daily at ${h
      .split(',')
      .map((x) => time(x, m))
      .join(' and ')}`;
  }
  if (plain && m && /^\d+$/.test(m) && h === '*') return `Hourly at :${m.padStart(2, '0')}`;
  return pattern;
}
