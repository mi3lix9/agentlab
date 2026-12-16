// The network: a request as an Effect, and the same as the promise function the transports and feeds take as their
// default fetcher.
import { Effect } from 'effect';
import { edge } from './edge.ts';
import { FetchError } from './errors.ts';

export type Fetched = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const request = (input: string | URL | Request, init?: RequestInit): Effect.Effect<Response, FetchError> =>
  Effect.tryPromise({
    try: () => fetch(input, init),
    catch: (cause) => new FetchError({ url: input instanceof Request ? input.url : String(input), cause }),
  });

export const fetched: Fetched = (input, init) => edge.promise(request(input, init));
