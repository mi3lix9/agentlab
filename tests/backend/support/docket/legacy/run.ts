// Running a feature's Effect as a test calls it: its value, or its refusal thrown as the DocketError it is on the wire. A
// refusal is a tagged error whose tag ends in NotFound (404), Forbidden (403), Refused (400), Conflict (409), TooLarge
// (413), Unsupported (415) or Unreachable (502).
import type { GrantOffer } from '@agentlab/core/docket';
import { Cause, Effect, Exit } from 'effect';

// A change Docket refuses, with what to tell the person and, when one tap clears it, what to offer them; the status is
// the one its route answers with (404 also hides whether the thing exists).
export class DocketError extends Error {
  readonly status: number;
  readonly offer: GrantOffer | undefined;

  constructor(message: string, status = 400, offer?: GrantOffer) {
    super(message);
    this.name = 'DocketError';
    this.status = status;
    this.offer = offer;
  }
}

const STATUS: [string, number][] = [
  ['NotFound', 404],
  ['Forbidden', 403],
  ['Conflict', 409],
  ['TooLarge', 413],
  ['Unsupported', 415],
  ['Unreachable', 502],
  ['Refused', 400],
];

interface Told {
  _tag: string;
  message: string;
  offer?: GrantOffer | undefined;
}

const isTold = (e: unknown): e is Told =>
  typeof e === 'object' && e !== null && '_tag' in e && 'message' in e && typeof e._tag === 'string';

// What a failure is thrown as: a refusal as the DocketError it is, anything else as it came.
export function thrown(error: unknown): unknown {
  if (!isTold(error)) return error;
  const status = STATUS.find(([suffix]) => error._tag.endsWith(suffix))?.[1];
  return status === undefined ? error : new DocketError(error.message, status, error.offer);
}

export function go<A, E>(effect: Effect.Effect<A, E>): A {
  const exit = Effect.runSyncExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw thrown(Cause.squash(exit.cause));
}

export async function goAsync<A, E>(effect: Effect.Effect<A, E>): Promise<A> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw thrown(Cause.squash(exit.cause));
}

// A service's methods as plain calls: each Effect run at once (so only those that finish at once belong in it), what is
// no Effect as it is.
export type Sync<S> = {
  [K in keyof S]: S[K] extends (...args: infer A) => Effect.Effect<infer R, unknown> ? (...args: A) => R : S[K];
};

type Method = (...args: unknown[]) => unknown;

export function syncOf<S extends object>(service: S): Sync<S> {
  const plain = Object.entries(service).map(([name, member]): [string, unknown] => {
    if (typeof member !== 'function') return [name, member];
    const call = member as Method;
    return [
      name,
      (...args: unknown[]) => {
        const out = call(...args);
        return Effect.isEffect(out) ? go(out as Effect.Effect<unknown>) : out;
      },
    ];
  });
  return Object.fromEntries(plain) as Sync<S>;
}
