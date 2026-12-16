// The hub's side: the Jobs center, every job the viewer may see across every stack's queues and the controls on them
// (the controller names each call as a wide event). The host's schedules are applier.service.ts's side.
import type { HubJob, JobsPage } from '@agentlab/core/hub-system';
import { Context, Effect, Layer } from 'effect';
import type { View } from '@/features/display/index.ts';
import { refusing, type Refusal } from '@/core/answer.ts';
import { hostAgain, hostLog, hostRunNow, hostSchedules } from './utils/host-jobs.ts';
import { jobAct, jobBulk, jobDetail, jobsPage, queueAct, scheduleAct } from './utils/screens.ts';

type Said = Effect.Effect<string, Refusal>; // the toast text
type Json = Record<string, unknown>;

export class JobsService extends Context.Service<
  JobsService,
  {
    readonly page: (v: View) => Effect.Effect<JobsPage, Refusal>;
    readonly detail: (
      v: View,
      source: string,
      queue: string,
      id: string,
    ) => Effect.Effect<{ job: HubJob; log: string[] }, Refusal>;
    readonly act: (v: View, body: Json) => Said;
    readonly bulk: (v: View, body: Json) => Said;
    readonly queue: (v: View, body: Json) => Said;
    readonly schedule: (v: View, body: Json) => Said;
    readonly hostLog: (v: View, id: string) => Effect.Effect<{ text: string }, Refusal>;
    readonly hostSchedules: (v: View) => Effect.Effect<unknown, Refusal>;
    readonly hostAgain: (v: View, which: string, body: Json) => Said;
    readonly hostRunNow: (v: View, body: Json) => Said;
  }
>()('agentlab/jobs/JobsService', {
  make: Effect.sync(() => ({
    page: (v) => Effect.tryPromise({ try: () => jobsPage(v), catch: refusing }),
    detail: (v, source, queue, id) =>
      Effect.tryPromise({ try: () => jobDetail(v, source, queue, id), catch: refusing }),
    act: (v, body) => Effect.tryPromise({ try: () => jobAct(v, body), catch: refusing }),
    bulk: (v, body) => Effect.tryPromise({ try: () => jobBulk(v, body), catch: refusing }),
    queue: (v, body) => Effect.tryPromise({ try: () => queueAct(v, body), catch: refusing }),
    schedule: (v, body) => Effect.tryPromise({ try: () => scheduleAct(v, body), catch: refusing }),
    hostLog: (v, id) => Effect.tryPromise({ try: () => hostLog(v, id), catch: refusing }),
    hostSchedules: (v) => Effect.tryPromise({ try: () => hostSchedules(v), catch: refusing }),
    hostAgain: (v, which, body) => Effect.tryPromise({ try: () => hostAgain(v, which, body), catch: refusing }),
    hostRunNow: (v, body) => Effect.tryPromise({ try: () => hostRunNow(v, body), catch: refusing }),
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
