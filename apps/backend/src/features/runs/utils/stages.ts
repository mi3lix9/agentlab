// What the reviews ask of the runs: whether a run is over, read from runs.db.
import { Effect, Layer } from 'effect';
import type { Stage } from '@agentlab/core/docket-model';
import { RunStages } from '@/features/reviews/index.ts';
import { RunsRepository } from '@/features/runs/repository.ts';
import { isOver } from './pipeline.ts';

export const runStagesLayer = Layer.effect(
  RunStages,
  Effect.gen(function* make() {
    const repo = yield* RunsRepository;
    return {
      over: (runId) => repo.stageOf(runId).pipe(Effect.map((stage) => stage !== undefined && isOver(stage as Stage))),
    };
  }),
).pipe(Layer.provide(RunsRepository.layer));
