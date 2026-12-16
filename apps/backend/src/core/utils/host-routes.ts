// A route of the host API: a contract's call and the effect that answers it. A feature's controller lists its routes;
// the host entry mounts them all on the API's socket, running each effect on the host's runtime.
import type { Call, Output } from '@agentlab/core/rpc';
import { serve } from '@agentlab/platform/rpc/fastify';
import type { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';

// Runs a route's effect: its value, or the failure it ended with.
export type HostAnswer = <A>(work: Effect.Effect<A, unknown>) => Promise<A>;

export interface HostRoute {
  readonly mount: (app: FastifyInstance, answer: HostAnswer) => void;
}

export const hostRoute = <C extends Call>(
  call: C,
  handler: (input: z.output<C['input']>) => Effect.Effect<Output<C> | z.input<C['output']>, unknown>,
): HostRoute => ({
  mount: (app, answer) => {
    serve(app, call, (input) => answer(handler(input)));
  },
});
