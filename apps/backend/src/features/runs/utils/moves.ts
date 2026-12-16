// A run's record in runs.db and its moves. A move is the run machine's pure step (XState's `transition`) on the saved
// snapshot: the new snapshot, the facts it changes, the effects it owes and its report to the Docket service are
// saved in one transaction, then the effects' lanes are drained and the run ticks. Nothing is kept in memory between
// moves, so a restart anywhere loses nothing.
import { Effect } from 'effect';
import {
  askOf,
  haltOf,
  restore,
  save,
  stageOf,
  step,
  stuckOf,
  type Effect as Owes,
  type PipelineEvent,
  type PipelineSnapshot,
} from '@/features/runs/machine.ts';
import { restoreTurn, saveTurn, turnStep } from '@/features/runs/turn.machine.ts';
import { CHAT_STAGES, type Hold, type Stage } from '@agentlab/core/docket-model';
import { resumeToOf, stopOf } from './over.ts';
import { ReviewsService } from '@/features/reviews/index.ts';
import { RunsRepository, type NewEffect, type StoredRun } from '@/features/runs/repository.ts';
import type { Binding } from './run-chats.ts';
import { laneOf, type Lane, type Owed, type ReportInput } from './owed.ts';
import {
  chatOf,
  factsFrom,
  HALT_RETRY_MS,
  messageOf,
  type Change,
  type Loaded,
  type PipelineDeps,
  type Report,
} from './pipeline.ts';
import { RunMissing, type T3Unreachable } from '@/features/runs/errors.ts';
import { set } from './log.ts';
import { resumableOf } from './resume.ts';
import { Deps, Jobs, locked, nowMs, type Services } from '@/features/runs/utils/services.ts';

const OWNER_NOTES = new Set(['the owner stopped the chat', 'the owner stopped the companion review']);

// The run a row of runs.db keeps.
export function loadedOf(row: StoredRun): Loaded {
  const facts = factsFrom(row.facts);
  const saved = row.saved;
  // a run held before holds were kept says why in its note
  if (saved.stuck && !saved.context.hold && OWNER_NOTES.has(facts.note)) saved.context.hold = 'owner';
  if (saved.stuck && !facts.heldMs) facts.heldMs = row.updatedMs; // held before it was kept when: no later than its save

  return { dispatch: row.dispatch, snapshot: restore(saved), facts, chats: row.chats };
}

// The run's issue, for people reading its jobs ('' for a run that is not there).
export function cardOf(row: StoredRun | undefined): { card: string; cardUrl: string } {
  const issue = row && loadedOf(row).dispatch.issue;
  return { card: issue?.identifier ?? '', cardUrl: issue?.url ?? '' };
}

// The run as runs.db has it now (undefined: no such run).
export function load(runId: string): Effect.Effect<Loaded | undefined, never, RunsRepository> {
  return Effect.gen(function* load() {
    const row = yield* (yield* RunsRepository).row(runId);
    return row && loadedOf(row);
  });
}

// The run, or a RunMissing failure.
export function loaded(runId: string): Effect.Effect<Loaded, RunMissing, RunsRepository> {
  return Effect.flatMap(load(runId), (run) => (run ? Effect.succeed(run) : Effect.fail(RunMissing.of(runId))));
}

export function store(runId: string, run: Loaded): Effect.Effect<void, never, RunsRepository> {
  return Effect.gen(function* store() {
    const now = yield* nowMs;
    yield* (yield* RunsRepository).save(runId, columnsOf(run, now), bindingOf(run, now));
  });
}

// The run's columns as it is now: its snapshot and facts, from which its stage is read.
export function columnsOf(run: Loaded, now: number) {
  return { saved: save(run.snapshot), facts: run.facts, updatedMs: now };
}

// The run's chats as it is now, bound to it as of `now`.
export function bindingOf(run: Loaded, now: number): Binding {
  return { chats: run.chats, atMs: now };
}

// The facts and chats alone, saved (nothing else runs in between: no await inside).
export function patch(runId: string, change: Change): Effect.Effect<Loaded, RunMissing, RunsRepository> {
  return Effect.gen(function* patch() {
    const run = yield* loaded(runId);
    change(run.facts, run.chats);
    yield* store(runId, run);
    return run;
  });
}

function watched(snapshot: PipelineSnapshot): Stage | '' {
  const stage = stageOf(snapshot);
  return CHAT_STAGES.includes(stage) && !stuckOf(snapshot) ? stage : '';
}

export interface Applied {
  stage: Stage;
  effects: Owes[];
}

// The run takes `event` (under its lock): undefined when its stage does not take it, or it left `from` (the stage the
// event was read in) meanwhile.
export function apply(
  runId: string,
  event: PipelineEvent,
  report: Report = {},
  change?: Change,
  from?: Stage,
): Effect.Effect<Applied | undefined, never, Services> {
  return locked(runId, applyUnlocked(runId, event, report, change, from));
}

// The same, for a unit that holds the run's lock already.
export function applyUnlocked(
  runId: string,
  event: PipelineEvent,
  report: Report = {},
  change?: Change,
  from?: Stage,
): Effect.Effect<Applied | undefined, never, Services> {
  return Effect.gen(function* applyUnlocked() {
    const d = yield* Deps;
    const takes = (run: Loaded | undefined): run is Loaded =>
      run !== undefined && run.snapshot.can(event) && (!from || stageOf(run.snapshot) === from);
    // what an over run can be resumed to is read from T3 first: from the load on, nothing waits, so nothing is lost
    const peek = yield* load(runId);
    if (!takes(peek)) {
      const at = yield* load(runId);
      yield* set({ decision: { event: event.type, why: at ? `${stageOf(at.snapshot)} does not take it` : 'no run' } });
      return undefined;
    }
    const to = stageOf(step(peek.snapshot, event)[0]);
    const ends = to === 'stopping' || to === 'stopped' || to === 'failed';
    const resumable = ends ? yield* resumableReport(runId, peek) : {};
    const run = yield* load(runId);
    if (!takes(run)) return undefined;
    const now = yield* nowMs;
    const hold = run.snapshot.context.hold;
    const before = watched(run.snapshot);
    const wasStuck = stuckOf(run.snapshot);
    const [next, owed] = step(run.snapshot, event);
    run.snapshot = next;
    change?.(run.facts, run.chats);
    const watching = watched(next);
    if (watching !== '' && watching !== before) run.facts.activeMs = now;
    if (stuckOf(next) && !wasStuck) run.facts.heldMs = now;
    const stage = stageOf(next);
    const asked = OWNERS.has(event.type);
    const rows: NewEffect[] = [];
    for (const e of owed) rows.push(...(yield* owedRows(d, now, runId, run, e, hold, asked)));
    const lanes = yield* commit(now, runId, run, rows, { ...resumable, ...report });
    if (event.type === 'nudged' && hold === 'refused') lanes.add('t3'); // what it held is pending again: send it now
    yield* set({
      run: { id: runId, attempt: next.context.attempt },
      issue: { key: run.dispatch.issue.identifier },
      stage: { from: stageOf(peek.snapshot), to: stage },
      decision: { event: event.type },
      ...(next.context.hold ? { hold: next.context.hold } : {}),
    });
    yield* kickAll(runId, lanes);
    return { stage, effects: owed };
  });
}

// What an ending run can be resumed to; when T3 can't be read now, left out (the run's later report says it).
function resumableReport(runId: string, run: Loaded): Effect.Effect<Pick<Report, 'resumable'>, never, Services> {
  return resumableOf(runId, run.dispatch, run).pipe(
    Effect.map((resumable) => ({ resumable })),
    Effect.catchTag('T3Unreachable', (e: T3Unreachable) =>
      set({ decision: { why: `resumable left out: ${e.why}` } }).pipe(Effect.as({})),
    ),
  );
}

// A report with no move (a try that failed, a wait): saved and sent like any other.
export function note(runId: string, report: Report, change?: Change): Effect.Effect<void, never, Services> {
  return locked(runId, noteUnlocked(runId, report, change));
}

export function noteUnlocked(runId: string, report: Report, change?: Change): Effect.Effect<void, never, Services> {
  return Effect.gen(function* noteUnlocked() {
    const run = yield* load(runId);
    if (!run) return;
    change?.(run.facts, run.chats);
    const lanes = yield* commit(yield* nowMs, runId, run, [], report);
    yield* kickAll(runId, lanes);
  });
}

function commit(
  now: number,
  runId: string,
  run: Loaded,
  rows: NewEffect[],
  report: Report,
): Effect.Effect<Set<Lane>, never, RunsRepository> {
  return Effect.gen(function* commit() {
    run.facts.reports += 1;
    const reported: NewEffect = {
      runId,
      key: `${runId}-report-${run.facts.reports}`,
      lane: 'link',
      effect: { effect: 'report', report: reportOf(runId, now, run, report) },
      state: 'pending',
      atMs: now,
    };
    const repo = yield* RunsRepository;
    yield* repo.commit(runId, columnsOf(run, now), bindingOf(run, now), [...rows, reported]);
    return new Set([...rows, reported].map((r) => r.lane));
  });
}

function kickAll(runId: string, lanes: Set<Lane>): Effect.Effect<void, never, Jobs> {
  return Effect.gen(function* kickAll() {
    const jobs = yield* Jobs;
    for (const lane of lanes) yield* jobs.drain(runId, lane);
    yield* jobs.kick(runId);
  });
}

// What the run reports now: its stage, its PR, what it asks (the kind from its machine, the text from the move),
// where its chats halt, what it can be resumed to, and (as it is over) why and by whom.
function reportOf(
  runId: string,
  now: number,
  run: Loaded,
  report: Report,
): ReportInput & { seq: number; atMs: number } {
  const stage = stageOf(run.snapshot);
  const state = haltOf(run.snapshot);
  const asks = askOf(run.snapshot);
  const pr = run.facts.pr ?? undefined;
  const why = stopOf(stage, run.facts.ended); // why it is over and by whom: the column's own words
  return {
    runId,
    seq: run.facts.reports,
    stage,
    atMs: now,
    detail: (report.detail ?? '').slice(0, 2000),
    ...(pr ? { pr } : {}),
    ...(asks === report.ask?.kind ? { ask: { kind: report.ask.kind, text: report.ask.text.slice(0, 4000) } } : {}),
    ...(report.picked !== undefined ? { picked: report.picked } : {}),
    ...(state ? { halt: report.halt ?? { state, why: run.snapshot.context.haltWhy.slice(0, 1000) } } : {}),
    ...(report.wait !== undefined ? { wait: report.wait } : {}),
    ...(report.resumable !== undefined ? { resumable: report.resumable, resumeTo: resumeToOf(report.resumable) } : {}),
    ...(why.stopCause ? why : {}),
  };
}

// The events only the owner's own action sends: what they owe a chat, they asked for.
const OWNERS: ReadonlySet<PipelineEvent['type']> = new Set([
  'nudged',
  'plan_answer',
  'answered',
  'resumed',
  'merge_answer',
]);

// The outbox rows an effect makes: a message into the run's chat is built now (the same text if it is done again) and
// moves that chat's turn, which refuses a message the run would send by itself (not `asked` by its owner) to a chat
// its owner stopped; the owner's Nudge of a run T3 would not take sends what it holds again, under the same keys.
function owedRows(
  d: PipelineDeps,
  now: number,
  runId: string,
  run: Loaded,
  e: Owes,
  hold: Hold | '',
  asked: boolean,
): Effect.Effect<NewEffect[], never, RunsRepository | ReviewsService> {
  return Effect.gen(function* owedRows() {
    run.facts.owed += 1;
    const key = `${runId}-a${run.snapshot.context.attempt}-${e.effect}-${run.facts.owed}`;
    const halts = run.snapshot.context.halts;
    // a stop sent again after T3 refused one waits HALT_RETRY_MS, doubling
    const due = e.effect === 'haltChats' && halts > 0 ? now + HALT_RETRY_MS * 2 ** (halts - 1) : 0;
    const row = (owed: Owed): NewEffect => ({
      runId,
      key,
      lane: laneOf(owed),
      effect: owed,
      state: 'pending',
      dueMs: due,
      atMs: now,
    });
    if (e.effect === 'nudge' && hold === 'refused') {
      yield* (yield* RunsRepository).releaseHeld(runId);
      return [];
    }
    if (e.effect === 'nudge' && run.facts.reviewBy === 'companion' && stageOf(run.snapshot) === 'reviewing') {
      // a companion review its owner stopped: the withdrawn hand-over goes, and the PR is handed over again
      yield* (yield* ReviewsService).dropWithdrawn(runId);
      return [row({ effect: 'startReview' })];
    }
    const text = messageOf(d, runId, run, e);
    if (text === undefined) return [row(e)];
    const thread = chatOf(run);
    if (!thread) return [];
    const turn = turnStep(restoreTurn(run.facts.turns[thread]), { type: asked ? 'nudge' : 'owe', key });
    if (!turn) return []; // its owner stopped the chat: the run sends nothing there by itself
    run.facts.turns[thread] = saveTurn(turn);
    return [row({ ...e, to: thread, text })];
  });
}

// A companion review hand-over of this run that is still open or taken: withdrawn (the companion stops its chat).
export function withdrawReviews(runId: string): Effect.Effect<number, never, ReviewsService> {
  return Effect.gen(function* withdrawReviews() {
    const reviews = yield* ReviewsService;
    return yield* reviews.withdrawOf(runId, yield* nowMs);
  });
}
