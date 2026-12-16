// What the Docket service sends for the owner: a run to start (or start again), a stop, an answer to what the run
// asked, a comment for its chat. Each holds the run's lock; an answer nothing waits on is refused (NotWaiting).
import { Effect } from 'effect';
import { begin, restore, save, stageOf, step, stuckOf, type PipelineEvent } from '@/features/runs/machine.ts';
import { CHAT_STAGES, type Stage } from '@agentlab/core/docket-model';
import { RunsRepository } from '@/features/runs/repository.ts';
import { approvedIn, freshFacts, planChatOf, type Decision, type Dispatch } from './pipeline.ts';
import { NotWaiting, type T3Unreachable } from '@/features/runs/errors.ts';
import { set } from './log.ts';
import { locked, nowMs, T3, type Services } from '@/features/runs/utils/services.ts';
import { resumableOf } from './resume.ts';
import { applyUnlocked, bindingOf, columnsOf, load, note, noteUnlocked } from './moves.ts';

// A run to start (or start again after it was stopping, stopped or failed); the same run while it goes on is a no-op,
// but one still queued here ticks now (its owner tried again).
export function startRun(dispatch: Dispatch): Effect.Effect<void, never, Services> {
  const runId = dispatch.runId;
  return locked(
    runId,
    Effect.gen(function* startRun() {
      const repo = yield* RunsRepository;
      const now = yield* nowMs;
      const settings = dispatch.settings;
      const old = yield* load(runId);
      yield* set({ run: { id: runId }, issue: { key: dispatch.issue.identifier }, decision: { event: 'start' } });
      if (old) {
        const stage = stageOf(old.snapshot);
        if (stage === 'queued') {
          yield* noteUnlocked(runId, { detail: `attempt ${old.snapshot.context.attempt}` }, (f) => {
            f.wait = '';
          });
          return;
        }
        if (stage !== 'stopping' && stage !== 'stopped' && stage !== 'failed') return;
        const [requeued] = step(old.snapshot, { type: 'requeue' });
        old.snapshot = restore({ stage: 'queued', context: { ...requeued.context, settings } });
        old.dispatch = dispatch;
        const {
          note: last,
          reports,
          owed,
          project,
          picked,
          plan,
          parts,
          risk,
          reasons,
          touches,
          pr,
          handed,
        } = old.facts;
        const kept = { note: last, reports, owed, project, picked, plan, parts, risk, reasons, touches, pr, handed };
        old.facts = { ...freshFacts(), ...kept, approved: approvedIn(old.facts) };
        old.chats = { work: '', plan: plan.length ? planChatOf(old.chats) : '', review: '' }; // its plan and chat are kept
        // the run, the issue and settings as now, and what the old attempt still owed (a chat's message, a merge: not
        // this attempt's) dropped, in one write
        yield* repo.requeue(runId, { ...columnsOf(old, now), dispatch }, bindingOf(old, now));
      } else {
        yield* repo.insert({
          runId,
          dispatch,
          saved: save(begin(settings)),
          facts: freshFacts(),
          updatedMs: now,
        });
      }
      const attempt = (yield* load(runId))?.snapshot.context.attempt ?? 1;
      yield* noteUnlocked(runId, { detail: `attempt ${attempt}` });
    }),
  );
}

// The run stops or fails (`ended` says why, as its card does); a run already over stays.
export function overUnlocked(
  runId: string,
  event: PipelineEvent,
  ended: string,
  note?: string,
): Effect.Effect<void, never, Services> {
  return applyUnlocked(runId, event, { detail: ended.slice(0, 2000) }, (f) => {
    f.ended = ended.slice(0, 2000);
    if (note !== undefined) f.note = note;
  }).pipe(Effect.asVoid);
}

// The run is stopping, its chats halt and its companion review is withdrawn.
export function stopRun(runId: string, by: string): Effect.Effect<void, never, Services> {
  return locked(runId, overUnlocked(runId, { type: 'stop' }, `stopped by ${by}`));
}

export function fail(runId: string, why: string): Effect.Effect<void, never, Services> {
  return locked(runId, failUnlocked(runId, why));
}

export function failUnlocked(runId: string, why: string): Effect.Effect<void, never, Services> {
  return overUnlocked(runId, { type: 'fail' }, why, why.slice(0, 300));
}

const WAITS: Record<string, Stage> = { plan: 'plan_ok', merge: 'merge_ok', question: 'blocked' };

// The owner's answer to what the run asked; one it does not wait on (any more) is refused.
export function decide(decision: Decision): Effect.Effect<void, NotWaiting, Services> {
  const id = decision.runId;
  return locked(
    id,
    Effect.gen(function* decide() {
      const now = yield* nowMs;
      const run = yield* load(id);
      if (!run) return yield* Effect.fail(NotWaiting.of('No such run.'));
      yield* set({
        run: { id },
        issue: { key: run.dispatch.issue.identifier },
        decision: { event: `decide ${decision.ask}` },
      });
      const text = (decision.text ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, 2000);
      const stop = () => overUnlocked(id, { type: 'stop' }, `stopped by ${decision.by}`);
      const move = (e: PipelineEvent, detail: string, change?: Parameters<typeof applyUnlocked>[3]) =>
        applyUnlocked(id, e, { detail: detail.slice(0, 2000) }, change).pipe(Effect.asVoid);
      switch (decision.ask) {
        case 'stop':
          if (decision.yes) yield* stop();
          return;
        case 'start':
          return; // the service starts runs itself
        case 'plan':
        case 'merge':
        case 'question':
          break;
        case 'stalled': {
          if (!stuckOf(run.snapshot)) return yield* Effect.fail(NotWaiting.of('Nothing waits on that answer here.'));
          if (!decision.yes) return yield* stop();
          if (run.snapshot.context.hold === 'gone') {
            return yield* Effect.fail(NotWaiting.of('Its chat is gone from T3: stop the run, then Resume it.'));
          }
          return yield* move({ type: 'nudged' }, `nudged by ${decision.by}`, (f) => {
            f.note = '';
            f.activeMs = now;
          });
        }
      }
      if (stageOf(run.snapshot) !== WAITS[decision.ask]) {
        return yield* Effect.fail(NotWaiting.of('Nothing waits on that answer here.'));
      }
      if (decision.ask === 'plan') {
        if (text) {
          return yield* move(
            { type: 'plan_answer', yes: false, change: true, text },
            `plan change asked: ${text}`,
            (f) => {
              Object.assign(f, { plan: [], parts: [], approved: false });
            },
          );
        }
        if (!decision.yes)
          return yield* overUnlocked(id, { type: 'plan_answer', yes: false, change: false }, 'plan declined');
        return yield* move({ type: 'plan_answer', yes: true, change: false }, 'plan approved', (f) => {
          f.approved = true;
        });
      }
      if (decision.ask === 'merge') {
        if (decision.yes) return yield* move({ type: 'merge_answer', yes: true }, `merge: yes (${decision.by})`);
        const said = 'Not merged. Merge it on GitHub when you want; Docket follows.';
        return yield* move({ type: 'merge_answer', yes: false }, said, (f) => {
          f.note = said;
        });
      }
      // a blocked run's question: the answer goes to the chat, and the run goes back where it was
      if (!text) return yield* Effect.fail(NotWaiting.of('Answer in words.'));
      yield* move({ type: 'answered', text }, `answered: ${text}`, (f) => {
        f.note = '';
      });
    }),
  );
}

// Tells Docket, for each issue, what its newest over run can be resumed to: runs that ended before this was reported
// (or while the link was down) become resumable too.
export function reportResumables(): Effect.Effect<void, T3Unreachable, Services> {
  return Effect.gen(function* reportResumables() {
    for (const r of yield* (yield* RunsRepository).newestPerIssue()) {
      if (r.stage !== 'failed' && r.stage !== 'stopped') continue;
      const resumable = yield* resumableOf(r.runId, r.dispatch);
      yield* note(r.runId, { resumable });
    }
  });
}

// The owner's plain comment on the issue reaches the run's work chat, like a message in it, while a chat of the run
// works; whether it took it.
export function steer(runId: string, text: string): Effect.Effect<boolean, never, RunsRepository | T3> {
  return Effect.gen(function* steer() {
    const run = yield* load(runId);
    if (!run?.chats.work || !CHAT_STAGES.includes(stageOf(run.snapshot))) return false;
    const said = `The owner commented on ${run.dispatch.issue.identifier}: ${text.slice(0, 2000)}`;
    const t3 = yield* T3;
    return yield* t3.message(run.chats.work, said).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  });
}
