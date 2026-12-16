// Chats a usage limit stopped, continued once the limit has reset by saying "continue" (T3's own resume needs the
// provider to give the reset time, and an account pool's "Quota resets in 2h 37m" reaches T3 only as the chat's text).
// Which chats and when: T3's `limited` read. Every chat of the agent: the owner's, a companion's, a review's, a worker's.
//
// A scan each minute keeps one wait per stopped T3 run (runs.db's waits), due a minute after its limit resets (an hour
// after the stop when nothing says when), and adds its delayed `resume` job, the wait's timer. The job says "continue"
// when it is due, unless the chat was started again some other way first or is settled (T3's `settled` read: archived,
// deleted, marked settled, written in or run since; then it is dropped, saying why); a refused "continue" is tried
// again each minute, then given up. The hub lists these as nudges, can send one at once, or cancel one: its job goes
// (the queue keeps the cancel, as for every job) and its run is never nudged again, but the wait stays until the reset.
import type { Job } from 'bullmq';
import { Context, Effect, Layer } from 'effect';
import { set, withLogger } from 'evlog/effect';
import { z } from 'zod';
import type { Nudge } from '@agentlab/core/accounts';
import type { JobView } from '@agentlab/core/jobs';
import {
  add,
  cancelJob,
  cancelledJobs,
  forgetCancelled,
  PREFIX,
  recordCancelled,
  viewOf,
} from '@agentlab/platform/queue';
import { T3 } from '@agentlab/t3';
import { isRecord } from '@agentlab/platform/utils/json';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { AgentQueue } from '@/core/queue.ts';
import { briefs } from '@/features/briefs/index.ts';
import { WaitsRepository } from './repository.ts';
import { jobId } from './utils/ids.ts';
import { moveWait } from './utils/moves.ts';
import { LISTED, nudgedSaid, nudgeOf, timesOf } from './utils/nudge.ts';
import { dueMsOf } from './utils/delay.ts';
import { isOpen } from './machine.ts';
import { MAX_TRIES, resume } from './utils/resume.ts';
import { settledIn, stoppedIn, type Stopped } from './utils/stopped.ts';

export const DROPPED = 'started again before it was due';
// {run: {data, at}}: the nudges the owner cancelled, as the Accounts app kept them before (carryOverCancelled)
export const CANCELLED = `${PREFIX}:resumer:cancelled`;
export const KEEP_MS = 3 * 86_400_000; // a nudge that is over is shown this long

export type ResumeData = z.output<typeof resume.schema>;
export type Outcome = { outcome: 'sent' } | { outcome: 'dropped'; note: string };
export interface Cancelled {
  data: ResumeData;
  atMs: number;
}
type Left = { run: string; title: string; why: string }[];
interface Kept {
  attempts?: number;
  by?: ResumeData['by'];
}

// A Python-era or pre-waits resume job's data: the wait's times were in it (epoch seconds; read once, into ms).
const secondsToMs = (seconds: number): number => Math.round(seconds * SECOND_MS);
const OldResume = z.object({
  run: z.string(),
  thread: z.string(),
  stopped: z.number(),
  resetsAt: z.number().nullable().catch(null),
  due: z.number(),
});
const OldCancelled = z.object({ data: resume.schema, at: z.number() });

export class WaitsService extends Context.Service<
  WaitsService,
  {
    readonly stoppedNow: Effect.Effect<Stopped[] | undefined>; // undefined: T3 could not say
    readonly settledNow: (runs: readonly string[]) => Effect.Effect<Record<string, string> | undefined>;
    readonly sayContinue: (thread: string) => Effect.Effect<{ ok: boolean; detail: string }>;
    // a stopped chat's wait and its job (attempts: the tries it has left; by: who asked for it)
    readonly keep: (s: Stopped, dueMs: number, nowMs: number, opts?: Kept) => Effect.Effect<void>;
    readonly scan: (nowMs: number) => Effect.Effect<void>;
    readonly listing: (nowMs: number) => Effect.Effect<Nudge[]>;
    // when the agent's usage limit lifts while a wait holds it (ms), else undefined; a cancelled nudge's wait holds too
    readonly pausedUntil: (nowMs: number) => Effect.Effect<number | undefined>;
    readonly nudgeNow: (run: string, nowMs: number, waitMs?: number) => Effect.Effect<string>;
    readonly nudgeAll: (
      nowMs: number,
      waitMs?: number,
    ) => Effect.Effect<{ continued: number; refused: Left; settled: Left }>;
    readonly cancel: (run: string, by: string, nowMs: number) => Effect.Effect<string>;
    readonly restore: (run: string, nowMs: number) => Effect.Effect<string>;
    readonly cancelledOf: (nowMs: number) => Effect.Effect<Map<string, Cancelled>>;
    readonly cancelledIn: (thread: string, nowMs: number) => Effect.Effect<string[]>;
    // the record the Accounts app kept before the queue had its own (CANCELLED), carried over into it once
    readonly carryOverCancelled: Effect.Effect<number>;
    // the waits of resume jobs made before runs.db kept them, from their data; how many
    readonly adoptJobs: (nowMs: number) => Effect.Effect<number>;
  }
>()('agentlab/waits/WaitsService', {
  make: Effect.gen(function* make() {
    const repo = yield* WaitsRepository;
    const queue = yield* AgentQueue;
    const t3 = yield* T3;
    const parsed = (data: unknown) => resume.schema.safeParse(data);

    const cancelledOf = (nowMs: number) =>
      Effect.promise(async () => {
        const out = new Map<string, Cancelled>();
        for (const c of (await cancelledJobs(queue, nowMs)).values()) {
          const data = c.view.name === resume.name ? parsed(c.data) : undefined;
          if (data?.success) out.set(data.data.run, { data: data.data, atMs: c.at });
        }
        return out;
      });
    const stoppedNow = t3.limited.pipe(
      Effect.map(stoppedIn),
      Effect.orElseSucceed(() => undefined),
    );
    const settledNow = (runs: readonly string[]) =>
      runs.length
        ? t3.settledRuns(runs).pipe(
            Effect.map(settledIn),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.succeed<Record<string, string> | undefined>({});
    const keep = (s: Stopped, dueMs: number, nowMs: number, { attempts, by = 'schedule' }: Kept = {}) =>
      Effect.gen(function* keep() {
        yield* repo.add({
          t3RunId: s.run,
          threadId: s.thread,
          stoppedMs: s.stopped,
          resetsMs: s.resets_at,
          dueMs,
          updatedMs: nowMs,
        });
        const wait = yield* repo.get(s.run);
        if (!wait || !isOpen(wait.state)) return; // resumed or cancelled already
        const data = { run: s.run, thread: s.thread, title: s.title, by };
        const delay = Math.max(0, wait.dueMs - nowMs);
        yield* Effect.promise(() =>
          add(queue, resume, data, { jobId: jobId(s.run), delay, ...(attempts ? { attempts } : {}) }),
        );
      });
    const listing = (nowMs: number) =>
      Effect.gen(function* listing() {
        const read: [Job, (typeof LISTED)[number]][] = [];
        for (const bull of LISTED)
          for (const job of yield* Effect.promise(() => queue.getJobs([bull])))
            if (job.name === resume.name) read.push([job, bull]);
        const cancelled = yield* cancelledOf(nowMs);
        const runs = [...read.map(([job]) => String((job.data as { run?: unknown }).run)), ...cancelled.keys()];
        const kept = yield* repo.some(runs);
        const byId = new Map<string, Nudge>();
        for (const [job, bull] of read) {
          const data = parsed(job.data);
          const wait = data.success ? kept.get(data.data.run) : undefined;
          // a job that moved on while we looked is shown as it is now
          if (data.success && wait) byId.set(job.id ?? data.data.run, nudgeOf(job, bull, data.data, wait));
        }
        for (const [run, { data: d, atMs }] of cancelled) {
          const wait = kept.get(run);
          if (byId.has(jobId(run)) || !wait) continue; // scheduled again
          const at = atMs / 1000;
          byId.set(jobId(run), { ...d, ...timesOf(wait), state: 'cancelled', at, tries: 0, note: '' });
        }
        const over = new Set(['sent', 'dropped', 'gave_up', 'cancelled']);
        return [...byId.values()]
          .filter((n) => !over.has(n.state) || nowMs - n.at * 1000 < KEEP_MS)
          .sort((a, b) => b.stopped - a.stopped);
      });
    const nudgeNow = (run: string, nowMs: number, waitMs = 100_000) =>
      Effect.gen(function* nudgeNow() {
        const job = yield* Effect.promise(() => queue.getJob(jobId(run)));
        const state = job ? yield* Effect.promise(() => job.getState()) : 'missing';
        const data = parsed(job?.data);
        if (!job || !data.success || (state !== 'delayed' && state !== 'failed'))
          return 'nothing is waiting to be nudged there';
        yield* repo.dueAt(run, nowMs, nowMs);
        yield* Effect.promise(async () => {
          await job.updateData({ ...data.data, by: 'hub' });
          if (state === 'failed') await job.retry('failed');
          else await job.promote();
        });
        yield* set({ wait: { run, by: 'hub' } });
        const end = Date.now() + waitMs;
        while (Date.now() < end) {
          yield* Effect.sleep('200 millis');
          const now = yield* Effect.promise(() => queue.getJob(job.id ?? ''));
          const s = now ? yield* Effect.promise(() => now.getState()) : 'missing';
          if (now && s === 'completed') return nudgedSaid(now.returnvalue);
          if (now && (s === 'failed' || (s === 'delayed' && now.attemptsMade > 0)))
            return now.failedReason || "T3 didn't take it";
        }
        return 'it is being sent: look again in a moment';
      }).pipe(withLogger('waits.nudge_now'));

    return {
      stoppedNow,
      settledNow,
      sayContinue: (thread) =>
        // what a stopped chat is told: a bare "continue" let a lead read its helpers' limit errors as failures
        t3.nudge(thread, briefs.resume('limit')).pipe(
          Effect.as({ ok: true, detail: '' }),
          Effect.catch((e) => Effect.succeed({ ok: false, detail: e.why })),
        ),
      keep,
      // a new stopped run gets its wait and job unless the owner cancelled its nudge; a waiting job whose chat is no
      // longer stopped, or is settled, runs now, and drops; a wait whose chat went on is over
      scan: (nowMs) =>
        Effect.gen(function* scan() {
          const stopped = yield* stoppedNow;
          if (!stopped) return; // T3 could not say: change nothing
          const cancelled = yield* cancelledOf(nowMs);
          for (const s of stopped) if (!cancelled.has(s.run)) yield* keep(s, dueMsOf(s), nowMs);
          const live = new Set(stopped.map((s) => s.run));
          const waiting: [Job, string][] = [];
          for (const job of yield* Effect.promise(() => queue.getJobs(['delayed']))) {
            const data = job.name === resume.name ? parsed(job.data) : undefined;
            if (!data?.success) continue;
            if (live.has(data.data.run)) waiting.push([job, data.data.run]);
            else yield* Effect.promise(() => job.promote());
          }
          const why = waiting.length ? yield* settledNow(waiting.map(([, run]) => run)) : {};
          for (const [job, run] of waiting) if (why?.[run]) yield* Effect.promise(() => job.promote());
          for (const w of yield* repo.open())
            if (!live.has(w.t3RunId) && cancelled.has(w.t3RunId))
              yield* moveWait(repo, w.t3RunId, { type: 'dropped' }, nowMs);
          yield* set({ waits: { stopped: stopped.length, settled: Object.keys(why ?? {}).length } });
        }).pipe(withLogger('waits.scan')),
      listing,
      pausedUntil: (nowMs) => repo.nextDue(nowMs),
      nudgeNow,
      // nudgeNow for every scheduled or failed nudge whose chat isn't settled, side by side; a settled one's job runs
      // now, to be dropped saying why. Cancelled nudges are not open, so never sent.
      nudgeAll: (nowMs, waitMs = 45_000) =>
        Effect.gen(function* nudgeAll() {
          const open = (yield* listing(nowMs)).filter((n) => n.state === 'scheduled' || n.state === 'failed');
          const why = (yield* settledNow(open.map((n) => n.run))) ?? {}; // T3 can't say: each job asks again
          const done: Left = [];
          for (const n of open) {
            const reason = why[n.run];
            if (!reason) continue;
            const job = yield* Effect.promise(() => queue.getJob(jobId(n.run)));
            if (job && (yield* Effect.promise(() => job.isDelayed()))) yield* Effect.promise(() => job.promote());
            done.push({ run: n.run, title: n.title, why: reason });
          }
          const go = open.filter((n) => !why[n.run]);
          const whys = yield* Effect.all(
            go.map((n) => nudgeNow(n.run, nowMs, waitMs)),
            { concurrency: 'unbounded' },
          );
          const refused = go.flatMap((n, i) => (whys[i] ? [{ run: n.run, title: n.title, why: whys[i] }] : []));
          return { continued: go.length - refused.length, refused, settled: done };
        }),
      // a scheduled or failed nudge's job cancelled as every job is (the Jobs page's cancel), so no scan adds it again
      cancel: (run, by, nowMs) =>
        Effect.gen(function* cancel() {
          const job = yield* Effect.promise(() => queue.getJob(jobId(run)));
          const state = job ? yield* Effect.promise(() => job.getState()) : 'missing';
          const data = parsed(job?.data);
          if (state === 'active') return 'it is being sent right now';
          if (!job || !data.success || (state !== 'delayed' && state !== 'waiting'))
            return 'nothing is waiting to be nudged there';
          const title = resume.title(data.data);
          yield* Effect.promise(() => cancelJob(queue, jobId(run), by, (j) => viewOf(queue, j, title), nowMs));
          yield* set({ wait: { run, cancelledBy: by } });
          return '';
        }).pipe(withLogger('waits.cancel')),
      // the hub's Undo of a cancel: the nudge scheduled again for when it was due (now, if that passed)
      restore: (run, nowMs) =>
        Effect.gen(function* restore() {
          const c = (yield* cancelledOf(nowMs)).get(run);
          const wait = yield* repo.get(run);
          if (!c || !wait) return "that nudge isn't cancelled";
          const data: ResumeData = { ...c.data, by: 'schedule' };
          yield* Effect.promise(async () => {
            await forgetCancelled(queue, jobId(run));
            await add(queue, resume, data, { jobId: jobId(run), delay: Math.max(0, wait.dueMs - nowMs) });
          });
          yield* set({ wait: { run, restored: true } });
          return '';
        }).pipe(withLogger('waits.restore')),
      cancelledOf,
      cancelledIn: (thread, nowMs) =>
        Effect.map(cancelledOf(nowMs), (all) =>
          [...all.values()].filter((c) => c.data.thread === thread).map((c) => c.data.run),
        ),
      carryOverCancelled: Effect.promise(async () => {
        const client = await queue.getBackend().client;
        let moved = 0;
        for (const [run, text] of Object.entries(await client.hgetall(CANCELLED))) {
          let raw: unknown;
          try {
            raw = JSON.parse(text);
          } catch {
            continue;
          }
          const read = OldCancelled.safeParse(raw);
          if (!read.success || !isRecord(raw)) continue;
          const { data, at } = read.data;
          const view: JobView = {
            queue: queue.name,
            id: jobId(run),
            name: resume.name,
            title: resume.title(data),
            state: 'cancelled',
            attempt: 0,
            attempts: MAX_TRIES,
            nextTryAt: null,
            failedReason: null,
            progress: null,
            createdAt: secondsToMs(at),
            finishedAt: secondsToMs(at),
          };
          // the whole data as it was kept: adoptJobs reads the wait's times in it
          await recordCancelled(queue, jobId(run), { by: 'the owner', at: secondsToMs(at), view, data: raw['data'] });
          moved += 1;
        }
        await client.del(CANCELLED);
        return moved;
      }),
      adoptJobs: (nowMs) =>
        Effect.gen(function* adoptJobs() {
          const datas: unknown[] = [];
          for (const job of yield* Effect.promise(() => queue.getJobs([...LISTED])))
            if (job.name === resume.name) datas.push(job.data);
          for (const c of (yield* Effect.promise(() => cancelledJobs(queue, nowMs))).values())
            if (c.view.name === resume.name) datas.push(c.data);
          let adopted = 0;
          for (const data of datas) {
            const old = OldResume.safeParse(data);
            if (!old.success || (yield* repo.get(old.data.run))) continue;
            const d = old.data;
            yield* repo.add({
              t3RunId: d.run,
              threadId: d.thread,
              stoppedMs: secondsToMs(d.stopped),
              resetsMs: d.resetsAt === null ? null : secondsToMs(d.resetsAt),
              dueMs: secondsToMs(d.due),
              updatedMs: nowMs,
            });
            adopted += 1;
          }
          return adopted;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WaitsRepository.layer));
}
