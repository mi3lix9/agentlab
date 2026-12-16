// How a failure of the agent's T3 is told to whoever asked: the owner's side (contracts' `runtime`) and a companion's
// (contracts' `bridge`).
import type { CallError } from '@agentlab/core';
import { LIMITED } from '@agentlab/core/bridge';
import { wireSecondsOrNull } from '@agentlab/core/wire-time';
import { refuse } from '@agentlab/platform/rpc/fastify';
import type { Ctx } from '@/core/agent-ctx.ts';

// A T3 failure by what a caller tells apart: @agentlab/t3's T3Unreachable and T3Refused (only accounts reaches T3).
interface T3Failure {
  readonly _tag: string;
  readonly why: string;
}

const TIMED_OUT = 't3 timed out';

// T3 refused (409), timed out (504) or could not be reached (502), in T3's words.
export function answerOf(error: T3Failure): CallError {
  if (error.why.endsWith(TIMED_OUT)) return refuse(504, TIMED_OUT);
  return refuse(error._tag === 'T3Refused' ? 409 : 502, error.why.slice(0, 400));
}

const isT3Failure = (error: unknown): error is T3Failure =>
  typeof error === 'object' && error !== null && '_tag' in error && 'why' in error && typeof error.why === 'string';

// A T3 call that failed, as the companion hears it: a timeout is 504, a usage limit its own status with the reset
// time, anything else 502 with T3's reason.
export function bridgeError(ctx: Ctx, error: unknown, what = 'T3'): CallError {
  const why = isT3Failure(error) && ['T3Unreachable', 'T3Refused'].includes(error._tag) ? error.why : String(error);
  if (why.endsWith(TIMED_OUT)) return refuse(504, TIMED_OUT);
  const [limited, resetsAt] = ctx.t3.limit(why);
  if (limited) return refuse(LIMITED, `${what}: ${why}`.slice(0, 400), { resets_at: wireSecondsOrNull(resetsAt) });
  return refuse(502, `${what}: ${why}`.slice(0, 400));
}
