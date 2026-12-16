// The card pipeline as a machine: which stage a run may go to from which, on what fact, and the effects each move owes
// (its `owe` actions). Pure: the agent's reconciler feeds it what it observed (T3's chats, the hand-over files, GitHub)
// and records the effects it owes in an outbox, in the same transaction as the new snapshot; a move it does not allow
// throws.
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import { z } from 'zod';
import {
  canMove,
  CHAT_STAGES,
  HALT_CHECKS,
  HALT_TRIES,
  HaltShown,
  HOLDS,
  Stage,
  type Ask,
  type Halt,
  type Hold,
} from '@agentlab/core/docket-model';

// Loose: a saved run keeps the keys the dispatch it came with has (its repository).
export const PipelineSettings = z.looseObject({
  plans: z.enum(['always', 'risky', 'never']), // when the owner OKs a plan
  merge: z.enum(['ask', 'low_risk', 'never']), // low_risk: an approved, green, low-risk PR merges alone
  rounds: z.number(), // fix rounds before the run asks the owner
});
export type PipelineSettings = z.infer<typeof PipelineSettings>;

export const SEND_BACKS = 2; // a partial hand-over is sent back this often before the owner is asked
export const REMINDERS = 1; // a chat that ended without its hand-over is reminded this often before the owner is asked
export const CONTINUES = 5; // a turn T3's restarts cut (and T3 did not continue) is told to carry on this often

export const PipelineContext = z.looseObject({
  settings: PipelineSettings,
  attempt: z.number(),
  rounds: z.number(), // fix rounds used in this attempt
  blockedFrom: Stage.nullable(),
  verdict: z.enum(['', 'approve', 'changes']),
  risky: z.boolean(), // the plan touches something risky (or says high risk)
  split: z.boolean(), // the plan splits into parts: the OK makes the later parts sub-issues
  halts: z.number(), // stops sent to T3 (or that T3 refused) since it stopped or failed
  checks: z.number(), // reads of T3 since the last stop was sent
  haltWhy: z.string(), // what the last halt step saw: T3's refusal, its chats' runs still going, or settled
  sendBacks: z.number(), // partial hand-overs sent back in this stage
  reminders: z.number(), // missing hand-overs reminded in this stage
  continues: z.number(), // restart-cut turns told to carry on in this stage
  hold: z.enum([...HOLDS, '']), // why a chat stage is stuck ('' : it is not)
});
export type PipelineContext = z.infer<typeof PipelineContext>;

export type ResumeTo = 'plan' | 'work' | 'review';

// Whether a plan needs its owner's OK before the work starts.
export function needsOk(settings: PipelineSettings, risky: boolean): boolean {
  return settings.plans === 'always' || (settings.plans === 'risky' && risky);
}

export type PipelineEvent =
  | { type: 'begin' } // the planning chat is owed
  | { type: 'resumed'; to: ResumeTo } // a run resumed goes straight to where its last one got to
  | { type: 'planned'; risky: boolean; split?: boolean }
  | { type: 'plan_answer'; yes: boolean; change: boolean; text?: string } // change: the owner asked for another plan
  | { type: 'question' } // the chat asks the owner something only they can answer
  | { type: 'answered'; text?: string }
  | { type: 'pr_opened' } // the work was handed over whole, with its PR
  | { type: 'handed'; outcome: 'partial' | 'missing'; missing?: string[] } // not whole: sent back, then the owner asked
  | { type: 'review_started' }
  | { type: 'review_fallback' } // the companion refused, was late or was withdrawn: the agent's own review chat does it
  // open: findings the review leaves open, blocking or not; ciFailing: CI fails on the PR. Only an approval with neither
  // goes to the merge; the others go to a fix round (or to the owner once the rounds ran out)
  | { type: 'reviewed'; verdict: 'approve' | 'changes'; open?: number; ciFailing?: boolean }
  | { type: 'fixed' }
  | { type: 'merge_answer'; yes: boolean }
  | { type: 'auto_merge'; lowRisk: boolean } // merge setting low_risk: the agent checked CI, risk and files
  | { type: 'merged' } // by the run, or by someone on GitHub
  | { type: 'merge_failed' } // no right to merge, or CI not green: the owner merges on GitHub, the run follows
  | { type: 'stop' }
  | { type: 'fail' }
  // a stopped or failed run's chats, each a fact the agent read from T3 or got from its stop call (why: what it saw)
  | { type: 'interrupt_sent'; why: string } // T3 took the stop for every chat that was running
  | { type: 'interrupt_failed'; why: string } // T3 refused it, or did not answer
  | { type: 'chats_settled'; why: string } // T3's database shows none of its chats' runs going
  | { type: 'still_running'; why: string } // T3's database still shows one going
  | { type: 'requeue' }
  | { type: 'stalled'; why: Hold } // the run's chat needs its owner (see Hold)
  | { type: 'cut' } // T3's restart cut the chat's turn and T3 did not continue it within its grace
  | { type: 'released' } // the chat runs again without the run sending anything (its owner wrote in it)
  | { type: 'nudged' }; // the owner's Nudge

// What a move owes, done by the agent's effect outbox; each is idempotent under the key the agent gives it.
export const Effect = z.discriminatedUnion('effect', [
  z.object({ effect: z.literal('startPlan') }), // the plan-and-work chat, in its worktree
  z.object({ effect: z.literal('goAhead') }), // the work prompt into the plan's chat
  z.object({ effect: z.literal('planChange'), text: z.string() }),
  z.object({ effect: z.literal('answer'), text: z.string() }), // the owner's answer into the chat that asked
  z.object({ effect: z.literal('split') }), // the later parts of a split plan become sub-issues on Docket
  z.object({ effect: z.literal('prReady') }), // the draft PR out of draft
  z.object({ effect: z.literal('startReview') }), // to the companion, or the agent's own review chat (again after a fix)
  z.object({ effect: z.literal('findings') }), // the review's findings into the work chat
  z.object({ effect: z.literal('sendBack'), missing: z.array(z.string()) }), // the plan steps a hand-over left out
  z.object({ effect: z.literal('remind') }), // the hand-over a chat ended without
  z.object({ effect: z.literal('carryOn') }), // a turn T3's restart cut and T3 did not continue
  z.object({ effect: z.literal('nudge') }), // the owner's Nudge: a "continue", or the held effect again
  z.object({ effect: z.literal('haltChats') }), // T3's stop for the run's chats that run
  z.object({ effect: z.literal('withdrawReview') }), // the companion's review hand-over, if one is open
  z.object({ effect: z.literal('merge') }),
]);
export type Effect = z.infer<typeof Effect>;
export type EffectName = Effect['effect'];

type Owed = (a: { context: PipelineContext; event: PipelineEvent }) => Effect | null;
const owe = (effect: Effect | Owed) => ({ type: 'owe' as const, params: effect });
// the go-ahead, and the split of a plan that has parts
const GO_AHEAD = [owe({ effect: 'goAhead' }), owe(({ context }) => (context.split ? { effect: 'split' } : null))];
const ANSWER = owe(({ event }) => ({ effect: 'answer', text: event.type === 'answered' ? (event.text ?? '') : '' }));
const STOPPABLE = { stop: { target: 'stopping' }, fail: { target: 'failed' } } as const;
const REQUEUE = { requeue: { target: 'queued', actions: 'nextAttempt' } } as const;
const QUESTION = (from: Stage) => ({ target: 'blocked', actions: { type: 'blockFrom', params: { from } } }) as const;

// A chat stage's own states: active while its chat works, stuck while the chat needs its owner (hold says why) until
// they nudge it, or the chat runs again by itself (released). A fact the chat hands over moves the run on as ever.
// While active: a hand-over that is not whole is sent back (or reminded), then the owner is asked; a turn T3's
// restart cut is told to carry on, CONTINUES times at most.
function watched(stage: Stage) {
  return {
    initial: 'active',
    entry: 'freshTries',
    states: {
      active: {
        on: {
          stalled: { target: 'stuck', actions: 'rememberHold' },
          handed: [
            {
              guard: 'sendBackLeft',
              actions: [
                'countSendBack',
                owe(({ event }) => ({
                  effect: 'sendBack',
                  missing: event.type === 'handed' ? (event.missing ?? []) : [],
                })),
              ],
            },
            { guard: 'reminderLeft', actions: ['countReminder', owe({ effect: 'remind' })] },
            { target: `#pipeline.blocked`, actions: { type: 'blockFrom', params: { from: stage } } },
          ],
          cut: [
            { guard: 'continueLeft', actions: ['countContinue', owe({ effect: 'carryOn' })] },
            { target: 'stuck', actions: 'holdRestart' },
          ],
        },
      },
      stuck: {
        on: {
          nudged: { guard: 'nudgeable', target: 'active', actions: ['clearHold', owe({ effect: 'nudge' })] },
          released: { target: 'active', actions: 'clearHold' },
        },
      },
    },
  } as const;
}

// stopping and failed: the run is over, its chats halt and its companion review is withdrawn. requesting: a stop
// must be sent; confirming: it was, and T3 is read until its chats' runs show settled (`settled`: halted for a failed
// run, stopped for a stopping one); HALT_CHECKS reads that still see one going send another stop, and HALT_TRIES
// stops (sent or refused) that did not settle them leave it stuck.
function halting<T extends string>(settled: T) {
  return {
    requesting: {
      entry: owe({ effect: 'haltChats' }),
      on: {
        chats_settled: { target: settled, actions: 'rememberHaltWhy' },
        interrupt_sent: { target: 'confirming', actions: ['countHalt', 'rememberHaltWhy'] },
        interrupt_failed: [
          { guard: 'haltTriesLeft', actions: ['countHalt', 'rememberHaltWhy', owe({ effect: 'haltChats' })] },
          { target: 'stuck', actions: ['countHalt', 'rememberHaltWhy'] },
        ],
      },
    },
    confirming: {
      on: {
        chats_settled: { target: settled, actions: 'rememberHaltWhy' },
        still_running: [
          { guard: 'haltChecksLeft', actions: ['countCheck', 'rememberHaltWhy'] },
          { guard: 'haltTriesSent', target: 'stuck', actions: ['countCheck', 'rememberHaltWhy'] },
          { target: 'requesting', actions: ['countCheck', 'rememberHaltWhy'] },
        ],
      },
    },
    stuck: {},
  } as const;
}

const OVER = [owe({ effect: 'withdrawReview' })];
// asked to stop: stopped only once a read of T3 saw its chats settled
const STOPPING = { initial: 'requesting', entry: OVER, states: halting('#pipeline.stopped'), on: REQUEUE } as const;
// failed (a fact already): its chats halt within it
const FAILING = {
  initial: 'requesting',
  entry: OVER,
  states: { ...halting('halted'), halted: {} },
  on: REQUEUE,
} as const;

export const pipeline = setup({
  types: {
    context: {} as PipelineContext,
    events: {} as PipelineEvent,
    input: {} as { settings: PipelineSettings; attempt?: number },
  },
  guards: {
    planNeedsOk: ({ context, event }) => event.type === 'planned' && needsOk(context.settings, event.risky),
    planApproved: ({ event }) => event.type === 'plan_answer' && event.yes && !event.change,
    planChange: ({ event }) => event.type === 'plan_answer' && event.change,
    approved: ({ event }) =>
      event.type === 'reviewed' && event.verdict === 'approve' && !event.open && event.ciFailing !== true,
    roundsLeft: ({ context }) => context.rounds < context.settings.rounds,
    mayAutoMerge: ({ context, event }) =>
      event.type === 'auto_merge' && context.settings.merge === 'low_risk' && event.lowRisk && !context.risky,
    mergeYes: ({ event }) => event.type === 'merge_answer' && event.yes,
    fromReview: ({ context }) => context.blockedFrom === 'reviewing',
    fromPlanning: ({ context }) => context.blockedFrom === 'planning',
    fromFixing: ({ context }) => context.blockedFrom === 'fixing',
    split: ({ context }) => context.split,
    toPlan: ({ event }) => event.type === 'resumed' && event.to === 'plan',
    toWork: ({ event }) => event.type === 'resumed' && event.to === 'work',
    sendBackLeft: ({ context, event }) =>
      event.type === 'handed' && event.outcome === 'partial' && context.sendBacks < SEND_BACKS,
    reminderLeft: ({ context, event }) =>
      event.type === 'handed' && event.outcome === 'missing' && context.reminders < REMINDERS,
    continueLeft: ({ context }) => context.continues < CONTINUES,
    nudgeable: ({ context }) => context.hold !== 'gone', // an archived or deleted chat takes nothing: Stop or Resume
    haltTriesLeft: ({ context }) => context.halts + 1 < HALT_TRIES,
    haltTriesSent: ({ context }) => context.halts >= HALT_TRIES,
    haltChecksLeft: ({ context }) => context.checks + 1 < HALT_CHECKS,
  },
  actions: {
    owe: (_args, _effect: Effect | null) => undefined, // recorded by the agent from the transition's actions
    blockFrom: assign({ blockedFrom: (_, params: { from: Stage }) => params.from }),
    rememberRisk: assign({
      risky: ({ event }) => event.type === 'planned' && event.risky,
      split: ({ event }) => event.type === 'planned' && event.split === true,
    }),
    rememberVerdict: assign({ verdict: ({ event }) => (event.type === 'reviewed' ? event.verdict : '') }),
    rememberHold: assign({ hold: ({ event }) => (event.type === 'stalled' ? event.why : '') }),
    clearHold: assign({ hold: '' as const }),
    countRound: assign({ rounds: ({ context }) => context.rounds + 1 }),
    resetRounds: assign({ rounds: 0 }),
    freshTries: assign({ sendBacks: 0, reminders: 0, continues: 0, hold: '' as const }),
    countSendBack: assign({ sendBacks: ({ context }) => context.sendBacks + 1 }),
    countReminder: assign({ reminders: ({ context }) => context.reminders + 1 }),
    countContinue: assign({ continues: ({ context }) => context.continues + 1 }),
    holdRestart: assign({ hold: 'restart' }),
    countHalt: assign({ halts: ({ context }) => context.halts + 1, checks: 0 }),
    countCheck: assign({ checks: ({ context }) => context.checks + 1 }),
    rememberHaltWhy: assign({ haltWhy: ({ event }) => ('why' in event ? event.why.slice(0, 300) : '') }),
    nextAttempt: assign({
      attempt: ({ context }) => context.attempt + 1,
      rounds: 0,
      verdict: '',
      blockedFrom: null,
      halts: 0,
      checks: 0,
      haltWhy: '',
      sendBacks: 0,
      reminders: 0,
      continues: 0,
      hold: '',
    }),
  },
}).createMachine({
  id: 'pipeline',
  initial: 'queued',
  context: ({ input }) => ({
    settings: input.settings,
    attempt: input.attempt ?? 1,
    rounds: 0,
    blockedFrom: null,
    verdict: '',
    risky: false,
    split: false,
    halts: 0,
    checks: 0,
    haltWhy: '',
    sendBacks: 0,
    reminders: 0,
    continues: 0,
    hold: '',
  }),
  states: {
    queued: {
      on: {
        begin: { target: 'planning', actions: owe({ effect: 'startPlan' }) },
        resumed: [
          { guard: 'toPlan', target: 'plan_ok' },
          { guard: 'toWork', target: 'working', actions: owe({ effect: 'goAhead' }) },
          { target: 'pr_open', actions: owe({ effect: 'prReady' }) },
        ],
        ...STOPPABLE,
      },
    },
    planning: {
      ...watched('planning'),
      on: {
        planned: [
          { guard: 'planNeedsOk', target: 'plan_ok', actions: 'rememberRisk' },
          { target: 'working', actions: ['rememberRisk', ...GO_AHEAD] },
        ],
        question: QUESTION('planning'),
        ...STOPPABLE,
      },
    },
    plan_ok: {
      on: {
        plan_answer: [
          {
            guard: 'planChange',
            target: 'planning',
            actions: owe(({ event }) => ({
              effect: 'planChange',
              text: event.type === 'plan_answer' ? (event.text ?? '') : '',
            })),
          },
          { guard: 'planApproved', target: 'working', actions: GO_AHEAD },
          { target: 'stopping' },
        ],
        ...STOPPABLE,
      },
    },
    working: {
      ...watched('working'),
      on: {
        pr_opened: { target: 'pr_open', actions: owe({ effect: 'prReady' }) },
        question: QUESTION('working'),
        ...STOPPABLE,
      },
    },
    pr_open: { on: { review_started: { target: 'reviewing', actions: owe({ effect: 'startReview' }) }, ...STOPPABLE } },
    reviewing: {
      ...watched('reviewing'),
      on: {
        reviewed: [
          { guard: 'approved', target: 'merge_ok', actions: 'rememberVerdict' },
          {
            guard: 'roundsLeft',
            target: 'fixing',
            actions: ['rememberVerdict', 'countRound', owe({ effect: 'findings' })],
          },
          { target: 'blocked', actions: ['rememberVerdict', { type: 'blockFrom', params: { from: 'reviewing' } }] },
        ],
        review_fallback: { actions: owe({ effect: 'startReview' }) },
        question: QUESTION('reviewing'),
        ...STOPPABLE,
      },
    },
    fixing: {
      ...watched('fixing'),
      on: {
        fixed: { target: 'reviewing', actions: owe({ effect: 'startReview' }) },
        question: QUESTION('fixing'),
        ...STOPPABLE,
      },
    },
    merge_ok: {
      on: {
        merge_answer: [{ guard: 'mergeYes', target: 'merging', actions: owe({ effect: 'merge' }) }, {}], // a no leaves it open
        auto_merge: { guard: 'mayAutoMerge', target: 'merging', actions: owe({ effect: 'merge' }) },
        merged: { target: 'merged' },
        ...STOPPABLE,
      },
    },
    merging: { on: { merged: { target: 'merged' }, merge_failed: { target: 'merge_ok' }, fail: { target: 'failed' } } },
    merged: { type: 'final' },
    blocked: {
      on: {
        // the owner's answer goes back to where the question came from; after the fix rounds ran out, to a new fix
        answered: [
          { guard: 'fromReview', target: 'fixing', actions: ['resetRounds', ANSWER] },
          { guard: 'fromPlanning', target: 'planning', actions: ANSWER },
          { guard: 'fromFixing', target: 'fixing', actions: ANSWER },
          { target: 'working', actions: ANSWER },
        ],
        ...STOPPABLE,
      },
    },
    stopping: STOPPING,
    stopped: { on: REQUEUE },
    failed: FAILING,
  },
});

export type PipelineSnapshot = SnapshotFrom<typeof pipeline>;

// What a run keeps of its machine (in the agent's runs.db), and the snapshot it comes back as. halt: a stopping,
// stopped or failed run's; one saved before halts existed comes back halted (stopped), as its stop or failure had
// already run its course, and one saved halting (before requesting and confirming) comes back requesting, so a stop is
// sent and confirmed. One saved stopped before stopping, its chats not halted yet, comes back stopping. stuck: a chat
// stage's chat needs its owner (none: active); one saved before holds were named comes back held as quiet.
// Loose: a saved run keeps the keys an older version wrote. A context saved before some fields existed lacks them.
export const SavedRun = z.looseObject({
  stage: Stage,
  halt: z.enum([...HaltShown.options, 'halting']).optional(),
  stuck: z.literal(true).optional(),
  context: PipelineContext.partial({
    halts: true,
    checks: true,
    haltWhy: true,
    split: true,
    sendBacks: true,
    reminders: true,
    continues: true,
    hold: true,
  }),
});
export type SavedRun = z.infer<typeof SavedRun>;

export function begin(settings: PipelineSettings, attempt = 1): PipelineSnapshot {
  return initialTransition(pipeline, { settings, attempt })[0];
}

// The next snapshot and the effects the move owes; an event the run's stage does not take is a bug, so it throws.
export function step(snapshot: PipelineSnapshot, event: PipelineEvent): [PipelineSnapshot, Effect[]] {
  if (!snapshot.can(event)) throw new Error(`a run in ${stageOf(snapshot)} cannot take ${event.type}`);
  const [next, actions] = transition(pipeline, snapshot, event);
  const owed = actions.filter((a) => a.type === 'owe').map((a) => a.params as Effect | null);
  return [next, owed.filter((e): e is Effect => e !== null)];
}

// The next snapshot alone.
export function move(snapshot: PipelineSnapshot, event: PipelineEvent): PipelineSnapshot {
  return step(snapshot, event)[0];
}

export function save(snapshot: PipelineSnapshot): SavedRun {
  const halt = haltOf(snapshot);
  const stuck = stuckOf(snapshot) ? { stuck: true as const } : {};
  return { stage: stageOf(snapshot), ...(halt ? { halt } : {}), ...stuck, context: snapshot.context };
}

export function restore(saved: SavedRun): PipelineSnapshot {
  const context = PipelineContext.parse({
    halts: 0,
    checks: 0,
    haltWhy: '',
    split: false,
    sendBacks: 0,
    reminders: 0,
    continues: 0,
    hold: '',
    ...saved.context,
  });
  if (saved.stuck && !context.hold) context.hold = 'quiet';
  const halt = saved.halt === 'halting' ? 'requesting' : saved.halt;
  let value: string | Record<string, string> = saved.stage;
  if (CHAT_STAGES.includes(saved.stage)) value = { [saved.stage]: saved.stuck ? 'stuck' : 'active' };
  else if (saved.stage === 'failed') value = { failed: halt ?? 'halted' };
  else if (saved.stage === 'stopping') value = halt === 'halted' ? 'stopped' : { stopping: halt ?? 'requesting' };
  else if (saved.stage === 'stopped') value = halt === undefined || halt === 'halted' ? 'stopped' : { stopping: halt };
  return pipeline.resolveState({ value, context });
}

export function stageOf(snapshot: PipelineSnapshot): Stage {
  const value = snapshot.value;
  return typeof value === 'string' ? value : (Object.keys(value)[0] as Stage);
}

// Where a stopping, stopped or failed run's chats stand; null for a run in any other stage.
export function haltOf(snapshot: PipelineSnapshot): Halt | null {
  const value = snapshot.value;
  if (value === 'stopped') return 'halted';
  if (typeof value === 'string') return null;
  if ('stopping' in value) return value.stopping;
  if ('failed' in value) return value.failed;
  return null;
}

// Whether a run in a chat stage is stuck there, waiting on its owner (its context's hold says why).
export function stuckOf(snapshot: PipelineSnapshot): boolean {
  const value = snapshot.value;
  if (typeof value === 'string') return false;
  return CHAT_STAGES.includes(stageOf(snapshot)) && Object.values(value)[0] === 'stuck';
}

// What the run waits on its owner for in this snapshot, if anything.
export function askOf(snapshot: PipelineSnapshot, mergeAnswered = false): Ask | null {
  const stage = stageOf(snapshot);
  if (stuckOf(snapshot)) return 'stalled';
  if (stage === 'plan_ok') return 'plan';
  if (stage === 'blocked') return 'question';
  if (stage === 'merge_ok' && snapshot.context.settings.merge === 'ask' && !mergeAnswered) return 'merge';
  return null;
}

// Every move the machine can make, as [from, to], also from within a stage's own states (to #pipeline.<stage>): each
// must be one STAGES allows (the tests check).
export function moves(): [Stage, Stage][] {
  const out: [Stage, Stage][] = [];
  const targets = (on: object | undefined): string[] =>
    Object.values(on ?? {})
      .flatMap((t: unknown): unknown[] => (Array.isArray(t) ? (t as unknown[]) : [t]))
      .map((one) => (one as { target?: string }).target ?? '')
      .filter(Boolean);
  for (const [from, node] of Object.entries(pipeline.config.states ?? {})) {
    for (const target of targets(node.on)) out.push([from as Stage, target as Stage]);
    for (const inner of Object.values(node.states ?? {})) {
      for (const target of targets(inner.on)) {
        if (target.startsWith('#pipeline.')) out.push([from as Stage, target.slice('#pipeline.'.length) as Stage]);
      }
    }
  }
  return out;
}

// Whether every move the machine can make is one STAGES allows.
export function agreesWithStages(): boolean {
  return moves().every(([from, to]) => canMove(from, to));
}
