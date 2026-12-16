import { CallError } from '@agentlab/core';

// A refusal's status by the end of its tag; one that carries a status of its own keeps it.
const STATUS: [string, number][] = [
  ['NotFound', 404],
  ['Forbidden', 403],
  ['Conflict', 409],
  ['TooLarge', 413],
  ['Unsupported', 415],
  ['Unreachable', 502],
  ['Unanswered', 504],
  ['Refused', 400],
];

// What an agent's call fails with: a refusal as the status the agent is told, any other failure as it came.
export function callErrorOf(error: unknown): unknown {
  if (typeof error !== 'object' || error === null || !('_tag' in error) || !('message' in error)) return error;
  const { _tag: tag, message } = error;
  if (typeof tag !== 'string' || typeof message !== 'string') return error;
  const given = 'status' in error && typeof error.status === 'number' ? error.status : undefined;
  const status = given ?? STATUS.find(([suffix]) => tag.endsWith(suffix))?.[1];
  return status === undefined ? error : new CallError(status, message, '');
}
