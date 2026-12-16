// How a chat's turn ended: finished, a T3 restart's cut, or its owner's stop. The one reading every service follows
// (Docket's runs, the companion's tasks): an owner's stop is final, a restart's cut is carried on, and a stop too fresh
// to tell waits for T3 to say.
import type { TurnRead } from './db/turns.ts';

// A run cut by a T3 restart ends this close to the server's start (T3 marks the runs it lost at shutdown or start).
export const RESTART_CUT_MS = 120_000;

// running: the chat or a chat it started has a run going; none: it never ran. The rest say how its newest run ended.
// owner_stopped: cancelled or interrupted by someone (the owner in T3, or agentlab's own stop) outside a restart.
export const TURN_ENDS = ['finished', 'failed', 'limit', 'restart_cut', 'owner_stopped'] as const;
export type TurnEnd = (typeof TURN_ENDS)[number];
export type TurnState = 'running' | 'none' | TurnEnd;

export type EndedBy = 'finished' | 'restart' | 'owner' | 'unsure';

export interface Turn extends Omit<TurnRead, 'requested' | 'limit' | 'ran'> {
  state: TurnState;
}

// Who stopped a run that was cancelled or interrupted at `ended` (epoch ms), judged at `now`. restart: when the running
// T3 server started (0: unknown); requested: when the run was asked for, when known (a cut run was live before the
// start). A restart's cut ends within RESTART_CUT_MS of the start; a stop after the start and under RESTART_CUT_MS ago
// is unsure, since a restart T3 has not written its new start for yet looks the same. Anything else is the owner's.
export function stopCause(
  stop: { ended: number; requested?: number },
  restart: number,
  now: number,
): 'restart' | 'owner' | 'unsure' {
  if (restart <= 0 || stop.ended <= 0) return 'owner';
  const live = stop.requested === undefined || stop.requested < restart;
  if (live && Math.abs(stop.ended - restart) <= RESTART_CUT_MS) return 'restart';
  return tooFresh(stop.ended, restart, now) ? 'unsure' : 'owner';
}

function tooFresh(ended: number, restart: number, now: number): boolean {
  return restart > 0 && ended > restart && now - ended < RESTART_CUT_MS;
}

export interface NewestRun {
  status: string;
  requested: number;
  ended: number;
}

// How a settled newest run ended. limit: a usage limit stopped it (read from its words or error).
export function endedHow(run: NewestRun, restart: number, limit = false): TurnEnd {
  if (run.status === 'completed') return limit ? 'limit' : 'finished';
  if (run.status === 'failed') return limit ? 'limit' : 'failed';
  if (run.status === 'cancelled' || run.status === 'interrupted') {
    // judged as if long after: a stop too fresh to tell is the owner's here, and endedBy says unsure
    return stopCause(run, restart, Number.POSITIVE_INFINITY) === 'restart' ? 'restart_cut' : 'owner_stopped';
  }
  return 'failed'; // rolled_back and any settled status T3 adds later
}

// Who ended a settled turn, judged at `now` (epoch ms).
export function endedBy(turn: Pick<Turn, 'state' | 'ended'>, restart: number, now: number): EndedBy {
  if (turn.state === 'restart_cut') return 'restart';
  if (turn.state !== 'owner_stopped') return 'finished';
  return tooFresh(turn.ended, restart, now) ? 'unsure' : 'owner';
}

// The turn a read shows, with how its newest run ended. restart: when the running T3 server started (0: unknown).
export function turnOf(read: TurnRead, restart: number): Turn {
  const { requested, limit, ran, ...base } = read;
  if (base.going.length) return { state: 'running', ...base };
  if (!ran) return { state: 'none', ...base };
  return { state: endedHow({ status: base.status, requested, ended: base.ended }, restart, limit), ...base };
}
