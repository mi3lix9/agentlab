// One dependency run as a machine. Every set is tried on the same base: the deployed release as the run found it, plus
// the accepted overlay. A set is checked here (install, typecheck, then the tests it can affect, one app or package at
// a time, capped); a test red on it is run again on it and on the base alone before anything is held: only a test red
// on the set both times and green on the base holds it back. Anything else is the base's or a flake, recorded and the
// set taken. A held set of many is bisected: each upgrade alone on top of what passed (a capped number; the rest wait
// for the next run). The run has a deadline: past it, what passed is taken and the rest waits. Pure: the job does the
// work and sends it what happened; the run is saved after every move, so a restart carries on where it was.
import { assign, initialTransition, setup, transition, type SnapshotFrom } from 'xstate';
import type { Candidate } from './utils/upgrade.ts';

export const MAX_ALONE = 4; // upgrades tried alone per run; the rest are tried at the next run
export const RUN_MAX_MS = 8 * 3600_000; // a run's whole time: past it, what passed is taken and the rest deferred

// One test run (an app's or a package's tests): green or red.
export interface JobResult {
  name: string;
  ok: boolean;
}

export interface Hold {
  candidate: Candidate;
  check: string; // download, install, typecheck, test
  log: string;
}

// A test that failed without the upgrade being its cause: green when run again (flaky), or red on the base too (it
// fails on this machine without the upgrade). Recorded as a bug to fix.
export interface Flake {
  job: string;
  kind: 'flaky' | 'base';
  log: string;
}

export interface Failure {
  log: string;
  jobs: JobResult[];
}

// What the reruns said: the tests that hold the upgrade back (red on it twice, green on the base), with why, and the
// failures that were not its.
export interface Verdict {
  upgrade: string[];
  log: string;
  flakes: Flake[];
  baseRed: string[]; // tests red on the base: any later red of theirs is the base's too
}

export interface RunContext {
  startedAt: number; // epoch ms
  release: string; // the deployed release's commit the run started from
  found: Candidate[];
  phase: 'together' | 'alone';
  trying: Candidate[]; // the set under check now (alone: what passed plus `alone`)
  alone: Candidate | null;
  queue: Candidate[]; // still to try alone
  passed: Candidate[]; // the set that passed last
  tries: number; // upgrades tried alone so far
  held: Hold[];
  deferred: Candidate[]; // left for the next run
  flakes: Flake[];
  baseRed: string[];
  notes: string[]; // why something was deferred
  error: string; // why a run ended as failed
}

export type RunEvent =
  | { type: 'found'; release: string; candidates: Candidate[] }
  | { type: 'unreachable'; reason: string }
  | { type: 'checked'; verdict: Verdict }
  | { type: 'check_failed'; check: string; log: string }
  | { type: 'deadline'; reason: string }
  | { type: 'accepted' };

export const STATES = ['finding', 'checking', 'bisecting', 'accepting', 'done', 'failed'] as const;
export type RunState = (typeof STATES)[number];
export const FINAL: readonly RunState[] = ['done', 'failed'];

export const setKey = (set: readonly Candidate[]): string => set.map((c) => `${c.kind}:${c.name}@${c.to}`).join(',');

export const redJobs = (jobs: readonly JobResult[]): string[] => jobs.filter((j) => !j.ok).map((j) => j.name);

// The upgrade a failure holds back: the one tried alone, or the only one tried together.
const tried = (c: RunContext): Candidate => {
  const candidate = c.phase === 'alone' ? c.alone : c.trying[0];
  if (!candidate) throw new Error('nothing was being tried');
  return candidate;
};

// The set's candidates that have not passed: deferred to the next run.
const undecided = (c: RunContext): Candidate[] => {
  const passed = new Set(c.passed.map((p) => setKey([p])));
  return [...c.trying, ...c.queue].filter((t) => !passed.has(setKey([t])));
};

const addFlakes = (known: readonly Flake[], more: readonly Flake[]): Flake[] => [
  ...known,
  ...more.filter((f) => !known.some((k) => k.job === f.job)),
];

export const runMachine = setup({
  types: {
    context: {} as RunContext,
    events: {} as RunEvent,
    input: {} as { at: number },
  },
  guards: {
    nothingFound: ({ event }) => event.type === 'found' && event.candidates.length === 0,
    togetherOfMany: ({ context }) => context.phase === 'together' && context.trying.length > 1,
    together: ({ context }) => context.phase === 'together',
    moreToTry: ({ context }) => context.queue.length > 0 && context.tries < MAX_ALONE,
    anyPassed: ({ context }) => context.passed.length > 0,
    upgradeAtFault: ({ event }) => event.type === 'checked' && event.verdict.upgrade.length > 0,
    upgradeAtFaultOfMany: ({ context, event }) =>
      event.type === 'checked' &&
      event.verdict.upgrade.length > 0 &&
      context.phase === 'together' &&
      context.trying.length > 1,
  },
  actions: {
    based: assign(({ event }) => (event.type === 'found' ? { release: event.release } : {})),
    tryAll: assign(({ event }) => {
      const found = event.type === 'found' ? event.candidates : [];
      return { found, trying: found, phase: 'together' as const };
    }),
    startBisect: assign(({ context }) => ({
      phase: 'alone' as const,
      queue: context.found,
      passed: [],
      trying: [],
      alone: null,
    })),
    holdFailed: assign(({ context, event }) =>
      event.type === 'check_failed'
        ? { held: [...context.held, { candidate: tried(context), check: event.check, log: event.log }] }
        : {},
    ),
    holdJudged: assign(({ context, event }) =>
      event.type === 'checked'
        ? { held: [...context.held, { candidate: tried(context), check: 'test', log: event.verdict.log }] }
        : {},
    ),
    judgedFlakes: assign(({ context, event }) =>
      event.type === 'checked'
        ? {
            flakes: addFlakes(context.flakes, event.verdict.flakes),
            baseRed: [...new Set([...context.baseRed, ...event.verdict.baseRed])],
          }
        : {},
    ),
    nextAlone: assign(({ context }) => {
      const [next, ...rest] = context.queue;
      if (!next) throw new Error('nothing left to try');
      return { alone: next, trying: [...context.passed, next], queue: rest, tries: context.tries + 1 };
    }),
    deferRest: assign(({ context }) => ({ deferred: [...context.deferred, ...context.queue], queue: [] })),
    deferAll: assign(({ context, event }) => ({
      deferred: [...context.deferred, ...undecided(context)],
      queue: [],
      trying: context.passed,
      notes: event.type === 'deadline' ? [...context.notes, event.reason] : context.notes,
    })),
    passTried: assign(({ context }) => ({ passed: context.trying })),
    why: assign(({ event }) =>
      event.type === 'unreachable' ? { error: `could not start from the release: ${event.reason}` } : {},
    ),
  },
}).createMachine({
  id: 'deps-run',
  initial: 'finding',
  context: ({ input }) => ({
    startedAt: input.at,
    release: '',
    found: [],
    phase: 'together',
    trying: [],
    alone: null,
    queue: [],
    passed: [],
    tries: 0,
    held: [],
    deferred: [],
    flakes: [],
    baseRed: [],
    notes: [],
    error: '',
  }),
  states: {
    finding: {
      on: {
        found: [
          { guard: 'nothingFound', target: 'done', actions: 'based' },
          { target: 'checking', actions: ['based', 'tryAll'] },
        ],
        unreachable: { target: 'failed', actions: 'why' },
      },
    },
    // a set held back here: a set of many goes to the bisect, one upgrade alone is held
    checking: {
      on: {
        checked: [
          { guard: 'upgradeAtFaultOfMany', target: 'bisecting', actions: ['judgedFlakes', 'startBisect'] },
          { guard: 'upgradeAtFault', target: 'bisecting', actions: ['judgedFlakes', 'holdJudged'] },
          { target: 'bisecting', actions: ['judgedFlakes', 'passTried'] },
        ],
        check_failed: [
          { guard: 'togetherOfMany', target: 'bisecting', actions: 'startBisect' },
          { target: 'bisecting', actions: 'holdFailed' },
        ],
        deadline: { target: 'bisecting', actions: 'deferAll' },
      },
    },
    // where to next, at once: a set that passed together is taken, else the next upgrade alone, else what passed
    bisecting: {
      always: [
        { guard: 'together', target: 'accepting', actions: 'deferRest' },
        { guard: 'moreToTry', target: 'checking', actions: 'nextAlone' },
        { guard: 'anyPassed', target: 'accepting', actions: 'deferRest' },
        { target: 'done', actions: 'deferRest' },
      ],
    },
    accepting: {
      always: { guard: ({ context }) => context.passed.length === 0, target: 'done' },
      on: { accepted: { target: 'done' } },
    },
    done: { type: 'final' },
    failed: { type: 'final' },
  },
});

export type RunSnapshot = SnapshotFrom<typeof runMachine>;

// What a run keeps on disk (run.json), and the snapshot it comes back as.
export interface SavedRun {
  state: RunState;
  context: RunContext;
}

export function begin(at: number): RunSnapshot {
  return initialTransition(runMachine, { at })[0];
}

export function stateOf(snapshot: RunSnapshot): RunState {
  const value = snapshot.value;
  if (typeof value !== 'string' || !(STATES as readonly string[]).includes(value)) {
    throw new Error(`a dependency run in no known state: ${JSON.stringify(value)}`);
  }
  return value;
}

// The next snapshot; an event the run's state does not take is a bug, so it throws.
export function move(snapshot: RunSnapshot, event: RunEvent): RunSnapshot {
  if (!snapshot.can(event)) throw new Error(`a dependency run in ${stateOf(snapshot)} cannot take ${event.type}`);
  return transition(runMachine, snapshot, event)[0];
}

export function save(snapshot: RunSnapshot): SavedRun {
  return { state: stateOf(snapshot), context: snapshot.context };
}

// A saved run back as a snapshot; one saved by another version of the machine (a state or context it doesn't know)
// throws, and the job starts over.
export function restore(saved: SavedRun): RunSnapshot {
  if (!(STATES as readonly string[]).includes(saved.state) || saved.state === 'bisecting') {
    throw new Error(`a saved dependency run in no state it can rest in: ${saved.state}`);
  }
  if (typeof saved.context.release !== 'string') throw new Error('a saved dependency run from an older job');
  return runMachine.resolveState({ value: saved.state, context: saved.context });
}
