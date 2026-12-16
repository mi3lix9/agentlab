// A call Cloudflare refuses (401 or 403) when the token lacks a permission.
import { Effect } from 'effect';
import { Needs } from '@/core/util.ts';
import type { ApiError } from '@/features/network/errors.ts';

// The refusal as a Needs naming the permission to add; any other failure stands.
export function deniedNeeds(error: ApiError, message: string): Effect.Effect<never, ApiError | Needs> {
  return error.status === 401 || error.status === 403 ? Effect.fail(new Needs(message)) : Effect.fail(error);
}

// `otherwise` when the call was refused for lack of a permission; any other failure stands.
export function deniedAs<A>(error: ApiError, otherwise: A): Effect.Effect<A, ApiError> {
  return error.status === 401 || error.status === 403 ? Effect.succeed(otherwise) : Effect.fail(error);
}
