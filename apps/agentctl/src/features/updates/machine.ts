// An update's lifecycle: an update never deploys while heavy work runs, and a release that comes up unhealthy is rolled
// back to the last one that came up healthy. update.json keeps the state and the steps each time the machine moves.
import { Effect } from 'effect';
import { setup, transition } from 'xstate';
import { Failed } from '@/core/util.ts';

export type UpdateState =
  | 'checking'
  | 'waiting'
  | 'deploying'
  | 'verifying'
  | 'rollingBack'
  | 'done'
  | 'held'
  | 'refused'
  | 'postponed'
  | 'rolledBack'
  | 'failed';

export type UpdateEvent =
  | { type: 'clear' } // no heavy work (or --force)
  | { type: 'heavy' } // heavy work runs: a scheduled update waits for it
  | { type: 'refuse' } // heavy work runs and a person started it without --force
  | { type: 'gaveUp' } // still heavy at the end of the wait: the next run tries again
  | { type: 'held' } // HEAD's release is one an earlier update rolled back
  | { type: 'deployed' }
  | { type: 'healthy' }
  | { type: 'unhealthy' } // apply, the agents or the services did not come up
  | { type: 'rolledBack' }
  | { type: 'rollbackFailed' }; // nothing to go back to, or going back failed too

export const updateMachine = setup({ types: { events: {} as UpdateEvent } }).createMachine({
  id: 'agentlab-update',
  initial: 'checking',
  states: {
    checking: {
      on: { clear: 'deploying', heavy: 'waiting', refuse: 'refused', held: 'held' },
    },
    waiting: { on: { clear: 'deploying', gaveUp: 'postponed' } },
    deploying: { on: { deployed: 'verifying', unhealthy: 'rollingBack' } },
    verifying: { on: { healthy: 'done', unhealthy: 'rollingBack' } },
    rollingBack: { on: { rolledBack: 'rolledBack', rollbackFailed: 'failed' } },
    done: { type: 'final' },
    held: { type: 'final' },
    refused: { type: 'final' },
    postponed: { type: 'final' },
    rolledBack: { type: 'final' },
    failed: { type: 'final' },
  },
});

export interface Step {
  state: UpdateState;
  at: number; // epoch s
  why: string;
}

// One move of the machine; a move it doesn't list throws (a bug).
export function next(from: UpdateState, event: UpdateEvent): UpdateState {
  const [snap] = transition(updateMachine, updateMachine.resolveState({ value: from, context: {} }), event);
  const to = snap.value;
  if (to === from) throw new Failed(`update: ${event.type} is not a move from ${from}`);
  return to;
}

// An update's way through the machine, saved (with every step) each time it moves.
export class Progress {
  state: UpdateState = 'checking';
  readonly steps: Step[];
  private readonly now: Effect.Effect<number>;
  private readonly save: (p: Progress) => Effect.Effect<void>;

  constructor(at: number, now: Effect.Effect<number>, save: (p: Progress) => Effect.Effect<void> = () => Effect.void) {
    this.steps = [{ state: 'checking', at, why: '' }];
    this.now = now;
    this.save = save;
  }

  send(event: UpdateEvent, why = ''): Effect.Effect<UpdateState, Failed> {
    return Effect.gen({ self: this }, function* moving() {
      this.state = yield* Effect.try({ try: () => next(this.state, event), catch: (e) => e as Failed });
      this.steps.push({ state: this.state, at: yield* this.now, why });
      yield* this.save(this);
      return this.state;
    });
  }
}
