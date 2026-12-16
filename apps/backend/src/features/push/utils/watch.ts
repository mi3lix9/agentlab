// What the phone-ping loop judges (watcher.service.ts): from what an agent's chats did, which finished or asked for
// something, and the ping each one is. The loop senses; a ping it decides on is a `bark` job in the hub's queue.
import type { Watched, WorkerRun } from '@agentlab/core/runtime';
import { MINUTE_MS, SECOND_MS, epochMs } from '@agentlab/platform/utils/time';
import type { T3ActivityApi } from '@/features/chats/index.ts';
import { endsWithQuestion, firstSentence, lastQuestion, plain, short } from '@/core/utils/text.ts';
import type { Ping } from './types.ts';
import { ping } from './bark.ts';
import type { BarkSettings } from './settings.ts';

export const POLL_MS = 4 * SECOND_MS; // until the agents' Accounts apps tell what their chats did through a changes feed
export const SETTLE_MS = 2 * MINUTE_MS; // without a new run before an orchestrator's job is done
export const QUICK_SETTLE_MS = 10 * SECOND_MS;
export const PER_THREAD_GAP_MS = 30 * SECOND_MS;
export const HOURLY_CAP = 40;

export type Kind = 'question' | 'approval' | 'reply' | 'failed' | 'done' | 'stopped';
type Outcome = 'reply' | 'failed' | 'done' | 'stopped';
// kind -> (icon, action in the title, Bark level)
export const KINDS: Readonly<Record<Kind, readonly [string, string, string]>> = {
  question: ['❓', 'Answer needed', 'timeSensitive'],
  approval: ['✋', 'Approval needed', 'timeSensitive'],
  reply: ['💬', 'Reply needed', 'timeSensitive'],
  failed: ['❌', 'Failed', 'timeSensitive'],
  done: ['✅', 'Done', 'active'],
  stopped: ['⏸', 'Stopped', 'active'],
};

// A top-level chat at work: from its first finished run until it pings (or a run of it is cancelled).
export interface Job {
  start: string | null; // when its first run was requested
  end: string; // when its latest run finished
  rid: string;
  status: string | null;
  title: string | null;
  proj: string | null;
  projId: string | null;
  workers: boolean; // orchestrator: worker chats ran in its project since it began
}

export interface Found {
  tid: string;
  kind: Kind;
  title: string | null;
  proj: string | null;
  head: string;
  detail: string;
}

// What one poll needs to judge its jobs (contracts' `runtime.watch`).
export class Reads {
  readonly texts: Map<string, string>;
  readonly running: Set<string>;
  readonly workers: WorkerRun[];

  constructor(w: Watched) {
    this.texts = new Map(Object.entries(w.texts));
    this.running = new Set(w.running);
    this.workers = w.workers;
  }

  text(rid: string): string {
    return this.texts.get(rid) ?? '';
  }

  // A worker chat in the job's project had a run since the job began (`running`: one still going).
  ran(job: Job, running: boolean): boolean {
    if (job.projId === null || job.start === null) return false;
    const start = job.start;
    return this.workers.some((w) => w.projectId === job.projId && w.requestedAt >= start && (w.going || !running));
  }

  // The chat, or a worker in its project since the job began, still has a run going.
  busy(tid: string, job: Job): boolean {
    return this.running.has(tid) || this.ran(job, true);
  }

  // Ms of quiet before a job is done: longer for orchestrators, woken once per worker report.
  settle(job: Job): number {
    if (!job.workers) job.workers = this.ran(job, false);
    return job.workers ? SETTLE_MS : QUICK_SETTLE_MS;
  }
}

function newJob(start: string | null): Job {
  return { start, end: '', rid: '', status: null, title: null, proj: null, projId: null, workers: false };
}

function outcome(reads: Reads, tid: string, job: Job, kind: Outcome): Found {
  return kind === 'reply'
    ? {
        tid,
        kind,
        title: job.title,
        proj: job.proj,
        head: lastQuestion(plain(reads.text(job.rid), 10 ** 6)),
        detail: plain(reads.text(job.rid)),
      }
    : {
        tid,
        kind,
        title: job.title,
        proj: job.proj,
        head: '',
        detail: plain(reads.text(job.rid)) || (kind === 'failed' ? 'The run stopped with an error.' : 'Finished.'),
      };
}

// The runs that finished since `from`, and what they and the jobs under way came to (`jobs`: this agent's, kept
// across polls); the newest finish seen.
export function finishedRuns(
  jobs: Map<string, Job>,
  w: Watched,
  s: BarkSettings,
  at: number,
  from: string,
): [Found[], string] {
  let runMark = from;
  const events: Found[] = [];
  const reads = new Reads(w);
  for (const r of w.runs) {
    if ((r.done ?? '') > runMark) runMark = r.done ?? '';
    if (r.worker) continue;
    if (r.status === 'cancelled') {
      jobs.delete(r.tid);
      continue;
    }
    const job = jobs.get(r.tid) ?? newJob(r.started);
    jobs.set(r.tid, job);
    Object.assign(job, {
      end: r.done ?? '',
      rid: r.rid,
      status: r.status,
      title: r.title,
      proj: r.proj,
      projId: r.projId,
    });
    if (r.status === 'failed' && r.limited) {
      jobs.delete(r.tid); // a usage limit: paused, not failed; the agent's resumer starts it again, no ping
    } else if (r.status === 'failed') {
      jobs.delete(r.tid);
      events.push(outcome(reads, r.tid, job, 'failed'));
    } else if (endsWithQuestion(reads.text(r.rid)) && !reads.busy(r.tid, job)) {
      jobs.delete(r.tid);
      events.push(outcome(reads, r.tid, job, 'reply'));
    }
  }
  for (const [tid, job] of jobs) {
    if (at - epochMs(job.end) < reads.settle(job) || reads.busy(tid, job)) continue;
    jobs.delete(tid);
    if (endsWithQuestion(reads.text(job.rid))) events.push(outcome(reads, tid, job, 'reply'));
    else if (epochMs(job.end) - epochMs(job.start) >= s.min_minutes * MINUTE_MS) {
      events.push(outcome(reads, tid, job, job.status === 'interrupted' ? 'stopped' : 'done'));
    }
  }
  return [events, runMark];
}

// The requests that began waiting since `from`, and the newest one seen.
export function newRequests(t3: T3ActivityApi, w: Watched, from: string): [Found[], string] {
  let reqMark = from;
  const events: Found[] = [];
  for (const r of w.requests) {
    if ((r.created ?? '') > reqMark) reqMark = r.created ?? '';
    if (r.status !== 'pending') continue;
    const [head, detail] = t3.describe(w.items[r.tid] ?? [], r.rqid, r.kind);
    events.push({
      tid: r.tid,
      kind: r.kind === 'user_input' ? 'question' : 'approval',
      title: r.title,
      proj: r.proj,
      head,
      detail,
    });
  }
  return [events, reqMark];
}

// The Bark ping for one finding about an agent's chat, to the agent's owner.
export function pingFor(t3: T3ActivityApi, agent: string, person: string, f: Found): Ping {
  const [icon, action, level] = KINDS[f.kind];
  return ping({
    person,
    title: `${icon} ${action} · ${agent}`,
    body: f.head || firstSentence(f.detail),
    subtitle: short(f.title ?? '', 42),
    level,
    group: agent,
    kind: f.kind,
    profile: agent,
    url: t3.threadLink(agent, f.tid),
  });
}
