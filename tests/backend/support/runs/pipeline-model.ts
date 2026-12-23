// The run machine, model-based: every snapshot reachable from a fresh run by a fixed alphabet of events (to a depth)
// keeps the rules the agent and the hub rely on: the owner can always act on a run that waits, a stop always ends
// one, a run that ends withdraws its companion review, and what is saved comes back the same. One settings' walk is
// seconds of work, so each of the settings is its own test file.
import { describe, expect, test } from 'bun:test';
import {
  askOf,
  begin,
  haltOf,
  restore,
  save,
  stageOf,
  step,
  stuckOf,
  type PipelineEvent,
  type PipelineSettings,
  type PipelineSnapshot,
  type SavedRun,
} from '#backend/src/features/runs/machine.ts';
import { canMove, CHAT_STAGES, HOLDS, type Stage } from '@agentlab/core/docket-model';

const EVENTS: PipelineEvent[] = [
  { type: 'begin' },
  { type: 'resumed', to: 'plan' },
  { type: 'resumed', to: 'work' },
  { type: 'resumed', to: 'review' },
  { type: 'planned', risky: true },
  { type: 'planned', risky: false, split: true },
  { type: 'plan_answer', yes: true, change: false },
  { type: 'plan_answer', yes: false, change: false },
  { type: 'plan_answer', yes: false, change: true, text: 'smaller' },
  { type: 'question' },
  { type: 'answered', text: 'yes' },
  { type: 'pr_opened' },
  { type: 'handed', outcome: 'partial', missing: ['2. Fix it'] },
  { type: 'handed', outcome: 'missing' },
  { type: 'review_started' },
  { type: 'review_fallback' },
  { type: 'reviewed', verdict: 'approve' },
  { type: 'reviewed', verdict: 'changes' },
  { type: 'reviewed', verdict: 'approve', open: 1 },
  { type: 'reviewed', verdict: 'approve', ciFailing: true },
  { type: 'fixed' },
  { type: 'merge_answer', yes: true },
  { type: 'merge_answer', yes: false },
  { type: 'auto_merge', lowRisk: true },
  { type: 'merged' },
  { type: 'merge_failed' },
  { type: 'stop' },
  { type: 'fail' },
  { type: 'interrupt_sent', why: 'took it' },
  { type: 'interrupt_failed', why: 'refused' },
  { type: 'chats_settled', why: 'settled' },
  { type: 'still_running', why: 'going' },
  { type: 'requeue' },
  ...HOLDS.map((why): PipelineEvent => ({ type: 'stalled', why })),
  { type: 'cut' },
  { type: 'released' },
  { type: 'nudged' },
];

// what only the owner sends: Stop, Resume (a requeue), Nudge and the answers to what the run asks
const OWNER: PipelineEvent[] = [
  { type: 'stop' },
  { type: 'requeue' },
  { type: 'nudged' },
  { type: 'plan_answer', yes: true, change: false },
  { type: 'merge_answer', yes: true },
  { type: 'answered', text: 'go on' },
];

const OPEN: Stage[] = [
  'queued',
  'planning',
  'plan_ok',
  'working',
  'pr_open',
  'reviewing',
  'fixing',
  'merge_ok',
  'blocked',
];

interface Reached {
  snapshot: PipelineSnapshot;
  path: string[];
  // which of EVENTS it takes, and the stage each of those moves ends in: stepping them again in every test costs seconds
  takes: boolean[];
  moves: { e: PipelineEvent; to: Stage }[];
}

// Every snapshot reachable within `depth` events, once each (by what is saved of it), with a path that reaches it.
function reachable(settings: PipelineSettings, depth: number): Reached[] {
  const seen = new Map<string, Reached>();
  const start = begin(settings);
  let frontier: Pick<Reached, 'snapshot' | 'path'>[] = [{ snapshot: start, path: [] }];
  for (let d = 0; d <= depth && frontier.length; d += 1) {
    const next: Pick<Reached, 'snapshot' | 'path'>[] = [];
    for (const r of frontier) {
      const key = JSON.stringify(save(r.snapshot));
      if (seen.has(key)) continue;
      const takes = EVENTS.map((e) => r.snapshot.can(e));
      const moves: Reached['moves'] = [];
      EVENTS.forEach((e, i) => {
        if (!takes[i]) return;
        const after = step(r.snapshot, e)[0];
        moves.push({ e, to: stageOf(after) });
        next.push({ snapshot: after, path: [...r.path, e.type] });
      });
      seen.set(key, { ...r, takes, moves });
    }
    frontier = next;
  }
  return [...seen.values()];
}

export function pipelineModel(settings: PipelineSettings): void {
  describe(`every run reachable with ${JSON.stringify(settings)}`, () => {
    const all = reachable(settings, 9);

    test('reaches every stage', () => {
      expect(new Set(all.map((r) => stageOf(r.snapshot)))).toEqual(
        new Set<Stage>([...OPEN, 'merging', 'merged', 'stopping', 'stopped', 'failed']),
      );
    });

    test('every move is one the stages allow', () => {
      // the forbidden moves are collected and checked once: an expect per move would be most of this test's time
      const forbidden: { path: string[]; e: string; ok: boolean }[] = [];
      for (const r of all) {
        const from = stageOf(r.snapshot);
        for (const { e, to } of r.moves) {
          if (from !== to && !canMove(from, to)) forbidden.push({ path: r.path, e: e.type, ok: false });
        }
      }
      expect(forbidden).toEqual([]);
    });

    test('an open run takes Stop and a failure from wherever it is, stuck or not', () => {
      for (const r of all.filter((x) => OPEN.includes(stageOf(x.snapshot)))) {
        expect({ path: r.path, stop: r.snapshot.can({ type: 'stop' }) }).toEqual({ path: r.path, stop: true });
        expect(r.snapshot.can({ type: 'fail' })).toBe(true);
      }
    });

    test('a run that waits on anyone always has an owner action; only a merge in flight and a merged run have none', () => {
      for (const r of all) {
        const stage = stageOf(r.snapshot);
        const acts = OWNER.filter((e) => r.snapshot.can(e)).map((e) => e.type);
        if (stage === 'merged' || stage === 'merging') expect(acts).toEqual([]);
        else expect({ path: r.path, stage, acts: acts.length > 0 }).toEqual({ path: r.path, stage, acts: true });
      }
    });

    test('what it asks the owner, it takes their answer to', () => {
      const answers = {
        stalled: { type: 'nudged' },
        plan: { type: 'plan_answer', yes: true, change: false },
        question: { type: 'answered', text: 'go on' },
        merge: { type: 'merge_answer', yes: true },
      } as const;
      for (const r of all) {
        const ask = askOf(r.snapshot);
        if (!ask) continue;
        if (ask === 'start' || ask === 'stop')
          throw new Error(`${r.path.join(' > ')}: asks the owner to ${ask}, which is never an ask`);
        // a chat archived or deleted in T3 takes no Nudge: Stop, then Resume
        if (ask === 'stalled' && r.snapshot.context.hold === 'gone') {
          expect(r.snapshot.can({ type: 'nudged' })).toBe(false);
          continue;
        }
        expect({ path: r.path, ask, takes: r.snapshot.can(answers[ask]) }).toEqual({ path: r.path, ask, takes: true });
      }
    });

    test('a stuck run is always in a chat stage, says why it holds, and nothing it owes by itself unsticks it', () => {
      for (const r of all.filter((x) => stuckOf(x.snapshot))) {
        expect(CHAT_STAGES).toContain(stageOf(r.snapshot));
        expect(HOLDS).toContain(r.snapshot.context.hold as (typeof HOLDS)[number]);
        for (const e of [
          { type: 'cut' },
          { type: 'handed', outcome: 'missing' },
          { type: 'stalled', why: 'quiet' },
        ] as const) {
          expect(r.snapshot.can(e)).toBe(false);
        }
      }
    });

    test('a run that stops or fails owes the withdrawal of its companion review and a stop of its chats', () => {
      for (const r of all.filter((x) => OPEN.includes(stageOf(x.snapshot)))) {
        for (const e of [{ type: 'stop' }, { type: 'fail' }] as const) {
          const owed = step(r.snapshot, e)[1].map((o) => o.effect);
          expect(owed).toContain('withdrawReview');
          expect(owed).toContain('haltChats');
        }
      }
    });

    test('a stopped, stopping or failed run is resumed only by a requeue, as the next attempt', () => {
      for (const r of all.filter((x) => ['stopping', 'stopped', 'failed'].includes(stageOf(x.snapshot)))) {
        expect(r.snapshot.can({ type: 'stop' })).toBe(false);
        const back = step(r.snapshot, { type: 'requeue' })[0];
        expect([stageOf(back), back.context.attempt]).toEqual(['queued', r.snapshot.context.attempt + 1]);
      }
    });

    test('what is saved comes back the same: stage, hold, halt, what it asks, what it takes', () => {
      for (const r of all) {
        const back = restore(JSON.parse(JSON.stringify(save(r.snapshot))) as SavedRun);
        expect([stageOf(back), stuckOf(back), haltOf(back), askOf(back), back.context]).toEqual([
          stageOf(r.snapshot),
          stuckOf(r.snapshot),
          haltOf(r.snapshot),
          askOf(r.snapshot),
          r.snapshot.context,
        ]);
        expect(EVENTS.map((e) => back.can(e))).toEqual(r.takes);
      }
    });
  });
}
