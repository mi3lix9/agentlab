// How a route answers: a feature's operation as one wide event with its refusals told to the person, and a refusal's
// own class. `Answer` is the service; a route runs what it returns with the entry's `Runner`.
import type { CallError } from '@agentlab/core';
import { errorText } from '@agentlab/core/text-rules';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Context, Effect, Layer } from 'effect';
import { withLogger, type EvlogLogger } from 'evlog/effect';

// What the person did can't be done, and why, in words for them (the hub answers 400 with it).
export class Refusal extends Error {
  override readonly name = 'Refusal';
}

// An ask the hub could not put on its queue at all (the queue is down): nothing waits for the companion, so the person
// is told to try again; one that is queued stays queued however late the companion answers.
export class NotQueued extends Error {
  override readonly name = 'NotQueued';
}

// A failure as a Refusal: one already is, anything else is told as it came.
export const refusing = (error: unknown): Refusal =>
  error instanceof Refusal ? error : new Refusal(errorText(error), { cause: error });

interface Refused {
  readonly message: string;
}

interface Tagged extends Refused {
  readonly _tag: string;
  readonly offer?: Record<string, unknown> | undefined; // what one tap would clear the refusal with
}

export type Settled<A, E> = { ok: true; value: A } | { ok: false; e: E };

export interface AnswerApi {
  // `work` as the wide event `action`: its value, or the failure it ended with
  settled<A, E>(action: string, work: Effect.Effect<A, E, EvlogLogger>): Effect.Effect<Settled<A, E>>;
  // the hub's: a refusal `work` fails with reaches the person in words (a Refusal, which the hub answers with 400)
  answered<A, E extends Refused>(action: string, work: Effect.Effect<A, E, EvlogLogger>): Effect.Effect<A, Refusal>;
  // Docket's: a refusal answers with its status (`statuses`, by tag)
  answeredWith<A, E extends Tagged>(
    action: string,
    work: Effect.Effect<A, E, EvlogLogger>,
    statuses: Readonly<Record<E['_tag'], number>>,
  ): Effect.Effect<A, CallError>;
}

export class Answer extends Context.Service<Answer, AnswerApi>()('agentlab/Answer') {
  static make(): AnswerApi {
    const settled = <A, E>(action: string, work: Effect.Effect<A, E, EvlogLogger>): Effect.Effect<Settled<A, E>> =>
      work.pipe(
        withLogger(action),
        Effect.match({
          onFailure: (e: E): Settled<A, E> => ({ ok: false, e }),
          onSuccess: (value: A): Settled<A, E> => ({ ok: true, value }),
        }),
      );
    return {
      settled,
      answered: (action, work) =>
        Effect.flatMap(settled(action, work), (out) =>
          out.ok ? Effect.succeed(out.value) : Effect.fail(new Refusal(out.e.message)),
        ),
      answeredWith: (action, work, statuses) =>
        Effect.flatMap(settled(action, work), (out) =>
          out.ok
            ? Effect.succeed(out.value)
            : Effect.fail(refuse(statuses[out.e._tag as keyof typeof statuses], out.e.message, out.e.offer)),
        ),
    };
  }

  static layer: Layer.Layer<Answer> = Layer.sync(Answer, () => Answer.make());
}
