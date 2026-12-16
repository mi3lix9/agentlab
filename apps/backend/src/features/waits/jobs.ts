// The waits feature's job: the timer of a wait (runs.db's waits keeps the wait itself). `resume` is its definition (the
// Accounts app registers it with the agent queue); `WaitsJobs` is what it does when it runs.
import { Context, Effect, Layer } from 'effect';
import { set, withLogger } from 'evlog/effect';
import { handle, type Handler } from '@agentlab/platform/queue';
import { AgentCtx } from '@/core/agent-ctx.ts';
import { Runner } from '@/core/runner.ts';
import { every } from '@/core/utils/loop.ts';
import { NudgeRefused } from './errors.ts';
import { WaitsRepository } from './repository.ts';
import { DROPPED, WaitsService, type Outcome, type ResumeData } from './service.ts';
import { moveWait } from './utils/moves.ts';
import { SETTLED } from './utils/nudge.ts';
import { SCAN_MS } from './utils/delay.ts';
import { postpone } from './utils/postpone.ts';
import { resume } from './utils/resume.ts';

export { MAX_TRIES, resume } from './utils/resume.ts';

type Resume = (data: ResumeData, later: () => Promise<never>, nowMs: number) => Effect.Effect<Outcome, NudgeRefused>;

export class WaitsJobs extends Context.Service<
  WaitsJobs,
  {
    // The resume job: "continue" when the chat is still stopped and not settled; a refusal fails, so it is tried again.
    // While T3 can't say which chats are stopped or settled, a scheduled one waits (`later`, without using a try); the
    // hub's "Nudge now" sends anyway.
    readonly resume: Resume;
    // the resume job's handler for the agent queue's worker
    readonly handlers: readonly Handler[];
    // each minute: a wait and its delayed resume job per chat a usage limit stopped
    readonly scanning: Effect.Effect<never>;
    // after a start: nudges cancelled before every job had a cancel stay cancelled, and the jobs from before runs.db kept
    // waits keep theirs (how many chats)
    readonly start: Effect.Effect<number>;
  }
>()('agentlab/waits/WaitsJobs', {
  make: Effect.gen(function* make() {
    const ctx = yield* AgentCtx;
    const run = (yield* Runner).promise;
    const waits = yield* WaitsService;
    const repo = yield* WaitsRepository;
    const resumed: Resume = (data, later, nowMs) =>
      Effect.gen(function* resuming() {
        yield* set({ wait: { run: data.run, by: data.by } });
        const [stopped, why] = yield* Effect.all([waits.stoppedNow, waits.settledNow([data.run])], {
          concurrency: 2,
        });
        const wait = yield* repo.get(data.run);
        // a job that runs again for a wait already over (a stalled one picked up again) says nothing twice
        if (wait?.state === 'resumed') return { outcome: 'sent' as const };
        if (wait?.state === 'cancelled') return { outcome: 'dropped' as const, note: DROPPED };
        const reason = why?.[data.run];
        if (reason) {
          yield* moveWait(repo, data.run, { type: 'dropped' }, nowMs);
          return { outcome: 'dropped' as const, note: `${SETTLED}${reason}` };
        }
        if ((!stopped || !why) && data.by === 'schedule') return yield* Effect.promise(later);
        if (stopped && !stopped.some((s) => s.run === data.run)) {
          yield* moveWait(repo, data.run, { type: 'dropped' }, nowMs);
          return { outcome: 'dropped' as const, note: DROPPED };
        }
        if (wait?.state === 'waiting') yield* moveWait(repo, data.run, { type: 'due' }, nowMs);
        const said = yield* waits.sayContinue(data.thread);
        if (!said.ok)
          return yield* Effect.fail(new NudgeRefused({ message: said.detail.slice(0, 200) || "T3 didn't take it" }));
        yield* moveWait(repo, data.run, { type: 'continued' }, nowMs);
        return { outcome: 'sent' as const };
      }).pipe(withLogger('waits.resume'));
    return {
      resume: resumed,
      handlers: [handle(resume, (data, job) => run(resumed(data, () => postpone(job), ctx.now())))],
      scanning: every(
        SCAN_MS,
        Effect.suspend(() => waits.scan(ctx.now())),
        (error) => {
          ctx.log.warn('the waits scan failed:', error);
        },
      ),
      start: Effect.gen(function* start() {
        yield* waits.carryOverCancelled; // nudges cancelled before every job had a cancel stay cancelled
        const adopted = yield* waits.adoptJobs(ctx.now()); // resume jobs from before runs.db kept waits
        if (adopted) ctx.log.info(`${adopted} chats a usage limit stopped keep their wait`);
        return adopted;
      }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(WaitsService.layer),
    Layer.provide(WaitsRepository.layer),
  );
}
