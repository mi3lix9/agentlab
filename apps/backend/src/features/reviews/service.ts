// The hand-over of a run's pull request to the owner's companion: made once per round, taken, answered or refused by
// the companion over the bridge, and withdrawn when the owner stops the review or the run no longer wants it. Every
// move goes through the hand-over machine (handover.machine.ts). Times are epoch ms, from the caller's clock.
import { Context, Effect, Layer } from 'effect';
import { handoverOver, moveHandover, type HandoverEvent } from './handover.machine.ts';
import { ReviewsRepository, type Open } from './repository.ts';
import type { Handover, NewHandover } from './schema.ts';

// What the companion hands back: its review, or why it can't.
export type Answer =
  | { state: 'done'; verdict: string; summary: string; url: string; head: string; findings: number }
  | { state: 'refused' | 'withdrawn'; problem: string };

const ANSWERED = { done: 'answer', refused: 'refuse', withdrawn: 'withdraw' } as const;

export class ReviewsService extends Context.Service<
  ReviewsService,
  {
    readonly get: (id: string) => Effect.Effect<Handover | undefined>;
    readonly all: () => Effect.Effect<Handover[]>;
    // handed over, once per id; `kept` is a finished review of the same PR at the same head, which answers it at once
    readonly handOver: (row: NewHandover, kept: Handover | undefined, nowMs: number) => Effect.Effect<void>;
    // the finished review of the PR at that head (by this run or an earlier one of the issue)
    readonly reviewedAt: (repo: string, number: number, head: string) => Effect.Effect<Handover | undefined>;
    // a late one is refused, with why
    readonly refuse: (row: Handover, why: string, nowMs: number) => Effect.Effect<Handover>;
    // the run no longer wants its open or taken hand-overs: withdrawn (the companion stops its review chat); how many
    readonly withdrawOf: (runId: string, nowMs: number) => Effect.Effect<number>;
    // the withdrawn ones go, when the PR is handed over again
    readonly dropWithdrawn: (runId: string) => Effect.Effect<void>;
    // open or taken ones with their runs, for the runs that ended without withdrawing them
    readonly openAll: () => Effect.Effect<Open[]>;
    readonly withdraw: (open: Open, nowMs: number) => Effect.Effect<void>;
    // what the companion `caller` sees: open ones, its own taken ones, its own withdrawn in the last `shownMs`
    readonly listedFor: (caller: string, shownMs: number, nowMs: number) => Effect.Effect<Handover[]>;
    // the companion takes one up: 'gone' when it is over or no more, 'elsewhere' when another took it
    readonly take: (id: string, caller: string, nowMs: number) => Effect.Effect<'taken' | 'gone' | 'elsewhere'>;
    readonly handBack: (id: string, caller: string, answer: Answer, nowMs: number) => Effect.Effect<'ok' | 'elsewhere'>;
  }
>()('agentlab/reviews/ReviewsService', {
  make: Effect.gen(function* make() {
    const repo = yield* ReviewsRepository;
    const moved = (state: Handover['state'], event: HandoverEvent['type']) => moveHandover(state, { type: event });

    const refuse = (row: Handover, why: string, nowMs: number) =>
      Effect.gen(function* refuse() {
        const state = moved(row.state, 'refuse');
        yield* repo.update(row.id, { state, problem: why, answeredMs: nowMs });
        return { ...row, state, problem: why };
      });

    const withdraw = (open: Open, nowMs: number) =>
      repo.update(open.id, {
        state: moved(open.state, 'withdraw'),
        problem: 'the run no longer wants it',
        answeredMs: nowMs,
      });

    return {
      get: repo.get,
      all: repo.all,
      handOver: (row, kept, nowMs) =>
        repo.add({
          ...row,
          ...(kept && {
            state: 'done' as const,
            verdict: kept.verdict,
            summary: kept.summary,
            url: kept.url,
            head: kept.head,
            findings: kept.findings,
            taker: kept.taker,
            takenMs: nowMs,
            answeredMs: nowMs,
          }),
        }),
      reviewedAt: repo.reviewedAt,
      refuse,
      withdrawOf: (runId, nowMs) =>
        Effect.gen(function* withdrawOf() {
          const open = yield* repo.openOf(runId);
          for (const h of open) yield* withdraw({ ...h, runId }, nowMs);
          return open.length;
        }),
      dropWithdrawn: repo.dropWithdrawn,
      openAll: repo.openAll,
      withdraw,
      listedFor: (caller, shownMs, nowMs) => repo.listedFor(caller, nowMs - shownMs),
      take: (id, caller, nowMs) =>
        Effect.gen(function* take() {
          const row = yield* repo.get(id);
          if (!row || handoverOver(row.state)) return 'gone' as const;
          if (row.taker && row.taker !== caller) return 'elsewhere' as const;
          yield* repo.update(id, {
            state: moved(row.state, 'take'),
            takenMs: row.takenMs ?? nowMs,
            taker: caller,
          });
          return 'taken' as const;
        }),
      handBack: (id, caller, answer, nowMs) =>
        Effect.gen(function* handBack() {
          const row = yield* repo.get(id);
          if (!row || handoverOver(row.state)) return 'ok' as const;
          if (row.taker && row.taker !== caller) return 'elsewhere' as const;
          const given =
            answer.state === 'done'
              ? {
                  verdict: answer.verdict,
                  summary: answer.summary,
                  url: answer.url,
                  head: answer.head,
                  findings: answer.findings,
                }
              : { problem: answer.problem };
          yield* repo.update(id, { ...given, state: moved(row.state, ANSWERED[answer.state]), answeredMs: nowMs });
          return 'ok' as const;
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ReviewsRepository.layer));
}
